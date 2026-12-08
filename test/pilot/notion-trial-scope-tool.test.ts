import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { compareExample } from "../../src/pilot/notion-orca/comparison.js";
import { trialScopeAnswer } from "../../src/pilot/notion-orca/orca.js";
import {
  bindTrialScopeTool,
  localTrialScopeTool,
  trialScopeTool,
  type ScopeToolAddress,
} from "../../src/pilot/notion-orca/trial-scope-tool.js";
import { config, fixture, id, row, target } from "./fixtures/phone-answer.js";
import { scopeProvider } from "./fixtures/scope-tool-host.js";

const workspace = { id: "fixture-files", guide: "# 안내\n`demo show`", help: "demo list  목록" };
const address: ScopeToolAddress = { worker: target.question.worker, callId: "synthetic-call-1" };
const params = { name: trialScopeTool.name, arguments: {} };
const frame = (id: string | number, params: unknown) => ({
  jsonrpc: "2.0",
  method: "tools/call",
  id,
  params,
});
const wait = (ms = 500) => ({ signal: new AbortController().signal, waitMs: ms, pollMs: 2 });
let dir: string;
const databases: sqlite.DatabaseSync[] = [];
const connections: ReturnType<ReturnType<typeof scopeProvider>["connect"]>[] = [];
beforeEach(() => {
  dir = mkdtempSync(
    join(realpathSync(new URL("../../node_modules", import.meta.url)), ".trial-scope-tool-"),
  );
});
afterEach(() => {
  for (const c of connections.splice(0)) c.close();
  for (const db of databases.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});
function database(name: string) {
  const db = openWorkflowDatabase(sqlite, join(dir, name + ".sqlite"));
  databases.push(db);
  return db;
}
function setup() {
  const db = database("controller"),
    native = database("provider");
  const service = localTrialScopeTool(db, target, workspace),
    host = scopeProvider(native, address),
    phone = fixture();
  const connect = (requestId: string | number = 1) => {
    const c = host.connect(requestId);
    connections.push(c);
    return c;
  };
  const saved = () => db.prepare("SELECT * FROM pilot_open_scope").get();
  return { db, native, service, host, phone, connect, saved };
}
describe("one answer on the original outstanding tool invocation", () => {
  it("resolves the original call over a local message channel after the verified phone submission and pins the original result paragraph", async () => {
    const f = setup(),
      c = f.connect(),
      tool = bindTrialScopeTool(f.service, c.endpoint, wait(), c.requestId);
    const response = once(c.provider, "message");
    const handled = new Promise<string>((resolve, reject) => {
      c.bridge.once("message", (p: unknown) => {
        void tool.callTool(p).then(resolve, reject);
      });
    });
    c.provider.postMessage(frame(c.requestId, params));
    await vi.waitFor(() => expect(f.saved()?.call_id).toBe(address.callId), { interval: 2 });
    expect(tool.listTools()).toEqual({ tools: [trialScopeTool] });
    expect(f.phone.calls).toEqual([]);
    expect(f.host.received()).toBeUndefined();
    const first = f.phone.answer;
    f.phone.state.items = [];
    expect(await f.service.collect(config, f.phone.http)).toBe("waiting");
    expect(f.phone.calls).toHaveLength(3);
    f.phone.state.items = [row(14), first];
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    expect(await response).toEqual([
      {
        jsonrpc: "2.0",
        id: c.requestId,
        result: { content: [{ type: "text", text: trialScopeAnswer }] },
      },
    ]);
    expect(await handled).toBe("answered");
    const firstReadCount = f.phone.calls.length;
    expect(firstReadCount).toBe(10);
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    expect(f.phone.calls).toHaveLength(firstReadCount);
    expect(JSON.parse(String(f.saved()?.copy)).answer.submissionId).toBe(id(9));
    const reopened = localTrialScopeTool(database("controller"), target, workspace);
    const duplicate = f.connect(),
      secondReply = vi.spyOn(duplicate.endpoint, "replyIfOpen");
    expect(await reopened.call(params, duplicate.endpoint, wait())).toBe("answered");
    expect(secondReply).not.toHaveBeenCalled();
    const completion = f.host.finish(compareExample(workspace));
    expect(reopened.recordResult({ ...completion, deliveryId: id(45) })).toBeUndefined();
    expect(reopened.recordResult({ ...completion, turnId: "a-new-turn" })).toBeUndefined();
    expect(reopened.recordResult({ ...completion, scope: "추가 지시" })).toBeUndefined();
    expect(f.saved()?.result).toBeNull();
    const result = reopened.recordResult(completion);
    expect(result).toMatchObject({
      pageId: target.binding.pageId,
      blockId: target.resultBlockId,
      turnId: address.worker.turnId,
    });
    expect(result?.text).toContain("demo list");
    expect(reopened.recordResult(completion)).toEqual(result);
  });
  it.each(["attempt", "receipt", "thread", "turn", "host", "instance", "call"])(
    "does not answer a different %s",
    async (field) => {
      const f = setup(),
        c = f.connect();
      expect(await f.service.call(params, c.endpoint, wait(5))).toBe("wait-ended");
      expect(await f.service.collect(config, f.phone.http)).toBe("saved");
      const changed = structuredClone(address);
      if (field === "attempt") changed.worker.binding.attemptId = "other";
      if (field === "receipt") changed.worker.receipt.dispatchId = "other";
      if (field === "thread") changed.worker.threadId = "other";
      if (field === "turn") changed.worker.turnId = "other";
      if (field === "host") changed.worker.hostId = "other";
      if (field === "instance") changed.worker.incarnationId = "other";
      if (field === "call") changed.callId = "new-call";
      f.native.prepare("UPDATE native_tool_call SET address=?").run(JSON.stringify(changed));
      expect(await f.service.call(params, c.endpoint, wait())).toBe("held");
      expect(f.host.received()).toBeUndefined();
      expect(f.saved()?.issued).toBe(0);
    },
  );
  it("reconnects only to a still-open call after losing the local connection and stores a late answer until then", async () => {
    const f = setup(),
      c = f.connect();
    const pending = f.service.call(params, c.endpoint, wait());
    f.host.disconnect();
    expect(await pending).toBe("disconnected");
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    expect(await f.service.call(params, c.endpoint, wait())).toBe("disconnected");
    const reopened = localTrialScopeTool(database("controller"), target, workspace),
      newConnection = f.connect("reconnected-rpc");
    const port = bindTrialScopeTool(
      reopened,
      newConnection.endpoint,
      wait(),
      newConnection.requestId,
    );
    const response = once(newConnection.provider, "message");
    expect(await port.callTool(frame(newConnection.requestId, params))).toBe("answered");
    expect((await response)[0]).toMatchObject({ id: newConnection.requestId });
    expect(f.host.received()?.text).toBe(trialScopeAnswer);
  });
  it("applies one model result when two controllers see the same waiting invocation", async () => {
    const f = setup(),
      c = f.connect();
    const second = localTrialScopeTool(database("controller"), target, workspace);
    const response = once(c.provider, "message"),
      received = vi.fn();
    c.provider.on("message", received);
    const pending = [
      f.service.call(params, c.endpoint, wait()),
      second.call(params, c.endpoint, wait()),
    ];
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    expect(await Promise.all(pending)).toEqual(["answered", "answered"]);
    await response;
    expect(received).toHaveBeenCalledTimes(1);
    expect(f.host.received()?.deliveryId).toBe(
      JSON.parse(String(f.saved()?.copy)).input.deliveryId,
    );
  });
  it("retains the phone copy when the native request expired and never replies to a replacement", async () => {
    const f = setup(),
      c = f.connect();
    const pending = f.service.call(params, c.endpoint, wait());
    f.host.expire();
    expect(await pending).toBe("expired");
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    expect(await f.service.call(params, f.connect().endpoint, wait())).toBe("expired");
    expect(f.host.received()).toBeUndefined();
    expect(f.saved()).toMatchObject({ issued: 0, answered: 0, result: null });
  });
  it("checks native expiry after the bridge sends but before the provider consumes its reply", async () => {
    const f = setup(),
      c = f.connect();
    expect(await f.service.call(params, c.endpoint, wait(5))).toBe("wait-ended");
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    const send = c.endpoint.replyIfOpen;
    vi.spyOn(c.endpoint, "replyIfOpen").mockImplementation((...args) => {
      const pending = send(...args);
      f.host.expire();
      return pending;
    });
    expect(await f.service.call(params, c.endpoint, wait())).toBe("expired");
    expect(f.host.received()).toBeUndefined();
    expect(f.saved()).toMatchObject({ issued: 1, answered: 0, result: null });
  });
  it("recovers a committed reply through independent observation, including a transport that never acknowledges", async () => {
    const f = setup(),
      c = f.connect();
    expect(await f.service.call(params, c.endpoint, wait(5))).toBe("wait-ended");
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    const actual = c.endpoint.replyIfOpen;
    const reply = vi.spyOn(c.endpoint, "replyIfOpen").mockImplementation(async (...args) => {
      await actual(...args);
      return new Promise<void>(() => {});
    });
    expect(await f.service.call(params, c.endpoint, wait(10))).toBe("answered");
    expect(await f.service.call(params, c.endpoint, wait())).toBe("answered");
    expect(reply).toHaveBeenCalledTimes(1);
  });
  it("holds a lost native observation after accepting the result until the original call can be read again", async () => {
    const f = setup(),
      c = f.connect();
    expect(await f.service.call(params, c.endpoint, wait(5))).toBe("wait-ended");
    expect(await f.service.collect(config, f.phone.http)).toBe("saved");
    const read = c.endpoint.observe;
    const flawed = {
      ...c.endpoint,
      observe: () => {
        const v = read();
        if (v?.state === "answered") throw Error("Synthetic read lost");
        return v;
      },
    };
    expect(await f.service.call(params, flawed, wait())).toBe("delivery-pending");
    expect(f.saved()?.answered).toBe(0);
    expect(await f.service.call(params, c.endpoint, wait())).toBe("answered");
  });
  it("gives the worker one zero-argument tool and withholds an unverified or unrelated Notion submission", async () => {
    const f = setup(),
      c = f.connect(),
      tool = bindTrialScopeTool(f.service, c.endpoint, wait(5), c.requestId);
    for (const invalid of [
      { name: "추가 지시", arguments: {} },
      { name: trialScopeTool.name, arguments: { token: "fixture", callId: "other" } },
      { name: "approve", arguments: {} },
    ])
      expect(await tool.callTool(frame(c.requestId, invalid))).toBe("held");
    expect(await tool.callTool(frame("other-rpc", params))).toBe("held");
    expect(f.saved()).toBeUndefined();
    expect(await tool.callTool(frame(c.requestId, params))).toBe("wait-ended");
    f.phone.answer.created_by.id = id(45);
    expect(await f.service.collect(config, f.phone.http)).toBe("waiting");
    f.phone.answer.properties.kind.select.name = "추가 지시";
    expect(await f.service.collect(config, f.phone.http)).toBe("waiting");
    expect(f.saved()).toMatchObject({ copy: null, issued: 0, answered: 0 });
  });
});
