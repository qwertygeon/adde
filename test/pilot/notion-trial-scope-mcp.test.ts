import { PassThrough } from "node:stream";
import * as sqlite from "node:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { it, describe, expect, vi } from "vitest";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  serveScopeStdio,
  scopeToolName,
  scopeAnswer,
  waitForScopeController,
  type ScopeReply,
} from "../../src/pilot/notion-orca/trial-scope-mcp.mjs";
import { openScopeChannel, scopePaths } from "../../src/pilot/notion-orca/trial-scope-channel.js";
import {
  inspectScope,
  advanceScopeAnswer,
} from "../../src/pilot/notion-orca/trial-scope-controller.js";
import { config, fixture, target } from "./fixtures/phone-answer.js";
import {
  nativeScopeState,
  scopedAssignmentLine,
} from "../../src/pilot/notion-orca/trial-scope-native.js";
const key = "dsp_" + "a".repeat(32),
  id = {
    threadId: "thread-original",
    turnId: "turn-original",
    sessionId: "session-original",
    callId: "call-original",
  },
  server = "adde_scope_aaaaaaaaaaaa";
const input: ScopeReply = {
  text: scopeAnswer,
  deliveryId: "00000000-0000-4000-8000-000000000009",
  version: 1,
  questionKey: key + "/scope",
};
const meta = {
  callId: id.callId,
  threadId: id.threadId,
  sessionId: id.sessionId,
  "x-codex-turn-metadata": { turn_id: id.turnId, account: "private" },
};
const result = {
  content: [{ type: "text", text: scopeAnswer }],
  _meta: { "adde/delivery": { id: input.deliveryId, key: input.questionKey, version: 1 } },
};
const evidence = {
  guide: { line: 4, command: "demo show" },
  help: { line: 2, command: "demo list" },
};
describe("restricted stdio MCP", () => {
  it("keeps the verified answer without exposing it when the native turn ends during the Notion read", async () => {
    const db = openWorkflowDatabase(sqlite, ":memory:"),
      phone = fixture(),
      worker = target.question.worker;
    try {
      const identity = { ...id, threadId: worker.threadId, turnId: worker.turnId };
      const channel = {
        observe: () => ({
          identity,
          connectionId: "original-connection",
          firstConnectionId: "original-connection",
        }),
        offer: vi.fn(),
      };
      let open = true;
      const connection = {
        channel: async () => channel,
        read: async () => ({ state: open ? ("open" as const) : ("expired" as const), worker }),
      };
      const inspection = await inspectScope(db, connection, worker.binding, worker.receipt);
      expect(inspection).toBeDefined();
      const http: typeof fetch = async (url, init) => {
        const response = await phone.http(url, init);
        open = false;
        return response;
      };
      const workspace = { id: "fixture", guide: "`demo show`", help: "demo list  목록" };
      expect(
        await advanceScopeAnswer(db, config, target, workspace, inspection!, http),
      ).toMatchObject({ status: "answer-delivery-pending" });
      const saved = db.prepare("SELECT copy,answered,result FROM pilot_open_scope").get();
      expect(typeof saved?.copy).toBe("string");
      expect(saved).toMatchObject({ answered: 0, result: null });
      expect(channel.offer).not.toHaveBeenCalled();
      const closed = await inspectScope(db, connection, worker.binding, worker.receipt);
      expect(await advanceScopeAnswer(db, config, target, workspace, closed!, http)).toEqual({
        status: "question-expired",
      });
      expect(channel.offer).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
  it("reconnects the waiting client after a controller restart without restoring the original socket", async () => {
    const directory = await mkdtemp(
      join(await realpath(new URL("../../node_modules", import.meta.url)), ".scope-"),
    );
    const profile = { directory, dispatchKey: key },
      stop = new AbortController();
    let channel = await openScopeChannel(profile);
    const answer = waitForScopeController(scopePaths(profile).manifest, id, stop.signal);
    try {
      await vi.waitFor(() => expect(channel.current()).toEqual(id));
      const original = channel.observe()!;
      await channel.close();
      channel = await openScopeChannel(profile);
      await vi.waitFor(() => expect(channel.current()).toEqual(id));
      expect(channel.observe()?.connectionId).not.toBe(original.connectionId);
      channel.offer(original, input);
      expect(channel.current()).toEqual(id);
      stop.abort();
      expect(await answer).toBeUndefined();
    } finally {
      stop.abort();
      await channel.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("negotiates, lists only one empty-argument tool and strips unrelated provider metadata", async () => {
    const sin = new PassThrough(),
      sout = new PassThrough(),
      frames: string[] = [];
    sout.on("data", (v: Buffer) => frames.push(v.toString()));
    const send = (m: object) => sin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n"),
      receive = vi.fn(async () => input);
    const serving = serveScopeStdio(sin, sout, receive);
    send({ method: "tools/list", id: "early" });
    send({ method: "initialize", id: 1, params: { protocolVersion: "2025-06-18" } });
    send({ method: "notifications/initialized" });
    send({ method: "tools/list", id: 2 });
    for (const [i, params] of [
      { name: "other", arguments: {}, _meta: meta },
      { name: scopeToolName, arguments: { pageId: "other" }, _meta: meta },
      { name: scopeToolName, arguments: {}, _meta: { callId: id.callId } },
    ].entries())
      send({ method: "tools/call", id: 20 + i, params });
    send({ method: "other", id: 24 });
    send({
      method: "tools/call",
      id: 30,
      params: { name: scopeToolName, _meta: meta },
    });
    await vi.waitFor(() => expect(frames.some((l) => l.includes(input.deliveryId))).toBe(true));
    send({
      method: "tools/call",
      id: 31,
      params: { name: scopeToolName, arguments: {}, _meta: meta },
    });
    sin.end();
    await serving;
    const parsed = frames.map((s) => JSON.parse(s));
    expect(parsed.find((f) => f.id === 1).result.protocolVersion).toBe("2025-06-18");
    expect(parsed.find((f) => f.id === 2).result.tools).toMatchObject([
      { name: scopeToolName, inputSchema: { additionalProperties: false } },
    ]);
    expect(parsed.filter((f) => f.error)).toHaveLength(6);
    expect(receive).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
    expect(parsed.find((f) => f.id === 30).result).toEqual(result);
    expect(frames.join("")).not.toContain("private");
  });
  it("closes a pending request on cancellation without writing a late result", async () => {
    const i = new PassThrough(),
      o = new PassThrough(),
      responses: string[] = [];
    o.on("data", (v) => responses.push(String(v)));
    const waiting = vi.fn(async (_id: unknown, signal: AbortSignal) => {
      await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      return input;
    });
    const serving = serveScopeStdio(i, o, waiting);
    for (const f of [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      { method: "notifications/initialized" },
      { id: 4, method: "tools/call", params: { name: scopeToolName, arguments: {}, _meta: meta } },
      { method: "notifications/cancelled", params: { requestId: 4 } },
    ])
      i.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\n");
    i.end();
    await serving;
    expect(waiting).toHaveBeenCalledOnce();
    expect(responses.join("")).not.toContain(scopeAnswer);
  });
});
function native(paged: boolean) {
  const evt = (type: string, payload: object) => ({ type, payload });
  const first = [
    evt("session_meta", {
      id: id.threadId,
      session_id: id.sessionId,
      cwd: "/fixture",
      history_mode: paged ? "paginated" : "legacy",
    }),
    evt("event_msg", { type: "task_started", turn_id: id.turnId }),
    evt("response_item", {
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: "ADDE two-file comparison. Assignment " + key + "\n" + scopedAssignmentLine,
        },
      ],
    }),
  ];
  const end = paged
    ? evt("event_msg", {
        type: "item_completed",
        thread_id: id.threadId,
        turn_id: id.turnId,
        item: {
          id: id.callId,
          type: "McpToolCall",
          server,
          tool: scopeToolName,
          arguments: {},
          status: "completed",
          result,
        },
      })
    : evt("event_msg", {
        type: "mcp_tool_call_end",
        turn_id: id.turnId,
        call_id: id.callId,
        invocation: { server, tool: scopeToolName, arguments: {} },
        result: { Ok: result },
      });
  const text = JSON.stringify({ key, kind: "scope-report", scope: scopeAnswer, ...evidence });
  const final = [
    evt("response_item", {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
    }),
    evt("event_msg", { type: "task_complete", turn_id: id.turnId, last_agent_message: text }),
  ];
  const encode = (events: unknown[]) =>
    events
      .map((v, i) => JSON.stringify({ ...(v as object), ...(paged ? { ordinal: i } : {}) }))
      .join("\n") + "\n";
  const read = (lines: string, identity = id) =>
    nativeScopeState(
      lines,
      "/fixture",
      key,
      server,
      identity,
      (t, p) => t === "compacted" || p.type === "thread_rolled_back" || p.forked_from_id != null,
    );
  return { first, end, final, encode, read, evt };
}
describe.each([false, true])("native readback, paginated=%s", (paged) => {
  it("only marks received from the matching provider end and final from the same completed turn", () => {
    const x = native(paged);
    expect(x.read(x.encode(x.first))).toEqual({ state: "open" });
    expect(
      x.read(
        x.encode([
          ...x.first,
          x.evt("response_item", {
            type: "function_call_output",
            call_id: id.callId,
            output: scopeAnswer,
          }),
        ]),
      ),
    ).toEqual({ state: "open" });
    expect(x.read(x.encode([...x.first, x.end, ...x.final]))).toEqual({
      state: "answered",
      input,
      final: evidence,
    });
    expect(x.read(x.encode([...x.first, ...x.final]))).toEqual({ state: "expired" });
    expect(x.read(x.encode([...x.first, x.end]).trimEnd())).toBeUndefined();
  });
  it("requires receipt before the final and accepts only empty native arguments", () => {
    const x = native(paged);
    const reversed = x.encode([...x.first, x.final[0], x.end, x.final[1]]);
    expect(x.read(x.encode([...x.first, x.final[0]]))).toEqual({ state: "expired" });
    expect(() => x.read(reversed)).toThrow();
    const good = x.encode([...x.first, x.end, ...x.final]);
    expect(x.read(good.replace('"arguments":{}', '"arguments":null'))).toMatchObject({
      state: "answered",
      final: evidence,
    });
    expect(() => x.read(good.replace('"arguments":{}', '"arguments":{"page":"other"}'))).toThrow();
  });
  it("holds a replaced call, foreign turn, reverted or duplicated result and refuses the wrong session", () => {
    const x = native(paged),
      good = x.encode([...x.first, x.end, ...x.final]);
    expect(() => x.read(good, { ...id, callId: "other" })).toThrow();
    expect(() => x.read(good, { ...id, sessionId: "other" })).toThrow();
    expect(() => x.read(x.encode([...x.first, x.end, x.end, ...x.final]))).toThrow();
    expect(() =>
      x.read(
        x.encode([
          ...x.first,
          x.end,
          ...x.final,
          x.evt("event_msg", { type: "thread_rolled_back" }),
        ]),
      ),
    ).toThrow();
    expect(() => x.read(good.replace("한국어 예시만", "다른 값"))).toThrow();
  });
});
