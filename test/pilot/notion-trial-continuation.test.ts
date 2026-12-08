import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  chmodSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  localTrialContinuation,
  trialFilesDigest,
  type CompletedTrialConversation,
  type TrialDirective,
} from "../../src/pilot/notion-orca/trial-continuation.js";
import { config, fixture, id, target, submitted } from "./fixtures/phone-answer.js";
import { continuationProvider } from "./fixtures/continuation-host.js";
import {
  bindTrialScopeTool,
  localTrialScopeTool,
  trialScopeTool,
} from "../../src/pilot/notion-orca/trial-scope-tool.js";
import { scopeProvider } from "./fixtures/scope-tool-host.js";
import { compareExample } from "../../src/pilot/notion-orca/comparison.js";

let dir: string;
const dbs: sqlite.DatabaseSync[] = [];
const materials: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(
    join(realpathSync(new URL("../../node_modules", import.meta.url)), ".trial-continuation-"),
  );
});
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const path of materials.splice(0)) if (existsSync(path)) chmodSync(path, 0o700);
  rmSync(dir, { recursive: true, force: true });
});
function db(name: string) {
  const result = openWorkflowDatabase(sqlite, join(dir, name + ".sqlite"));
  dbs.push(result);
  return result;
}
const files = {
  guide: readFileSync(new URL("../../examples/notion-orca/안내서.md", import.meta.url), "utf8"),
  help: readFileSync(new URL("../../examples/notion-orca/help.txt", import.meta.url), "utf8"),
};
function materialize(path: string) {
  mkdirSync(path, { mode: 0o700 });
  writeFileSync(join(path, "안내서.md"), files.guide, { mode: 0o400 });
  writeFileSync(join(path, "help.txt"), files.help, { mode: 0o400 });
  chmodSync(path, 0o500);
  materials.push(path);
}
function setup(firstResult = "한국어 예시만 검토했습니다.", workClosed = true) {
  const path = join(dir, "original-fixture");
  materialize(path);
  const { worker } = target.question;
  const original: CompletedTrialConversation = {
    attempt: target.attempt,
    receipt: target.receipt,
    ownerId: target.binding.authorizedUserId,
    pageId: target.binding.pageId,
    requestId: target.binding.submissionId,
    result: { blockId: target.resultBlockId, version: 1, text: firstResult, turnId: worker.turnId },
    threadId: worker.threadId,
    hostId: worker.hostId,
    terminal: worker.terminal,
    incarnationId: worker.incarnationId,
    workClosed,
    environment: {
      providerAccount: "synthetic-account",
      filesDigest: trialFilesDigest(files),
      effectivePermissions: "synthetic:two-files-readonly,scope-tool-only,no-network",
    },
  };
  const copy: TrialDirective = {
    kind: "추가 지시",
    submissionId: id(61),
    pageId: original.pageId,
    resultBlockId: original.result.blockId,
    resultVersion: 1,
    instructionVersion: original.attempt.instructionVersion,
    text: "영문 예시도 비교해 주세요",
    submitter: { kind: "person", userId: original.ownerId },
    createdAt: submitted,
    editedAt: submitted,
  };
  const controller = db("controller"),
    native = db("provider"),
    provider = continuationProvider(native, original, path);
  const run = localTrialContinuation(controller, original);
  const again = () => localTrialContinuation(db("controller"), original);
  const saved = (submission = copy.submissionId) =>
    controller.prepare("SELECT * FROM pilot_directive WHERE submission=?").get(submission);
  const results = () =>
    controller.prepare("SELECT original FROM pilot_completed_result").get()?.original;
  const count = () => native.prepare("SELECT count(*) AS n FROM provider_input").get()?.n;
  return { path, original, copy, provider, run, again, saved, results, count, controller, native };
}
describe("a separate phone instruction for the result shown on the same page", () => {
  it("links the open-call Korean report and a separately submitted English-example follow-up in the same thread without changing the completed Work", async () => {
    const address = { worker: target.question.worker, callId: "original-scope-call" };
    const material = { ...files, id: "original-material" };
    const tool = localTrialScopeTool(db("scope-controller"), target, material),
      provider = scopeProvider(db("scope-provider"), address),
      call = provider.connect();
    try {
      const port = bindTrialScopeTool(
        tool,
        call.endpoint,
        {
          signal: new AbortController().signal,
          waitMs: 500,
          pollMs: 1,
        },
        call.requestId,
      );
      const pending = port.callTool({
        jsonrpc: "2.0",
        id: call.requestId,
        method: "tools/call",
        params: { name: trialScopeTool.name, arguments: {} },
      });
      expect(await tool.collect(config, fixture().http)).toBe("saved");
      expect(await pending).toBe("answered");
      const report = tool.recordResult(provider.finish(compareExample(material)));
      expect(report?.blockId).toBe(target.resultBlockId);
      const f = setup(report!.text);
      const old = f.results();
      expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "continued" });
      const input = await f.provider.host.input(f.copy.submissionId);
      expect(input).toMatchObject({
        role: "user",
        text: "영문 예시도 비교해 주세요",
        parentTurnId: report!.turnId,
        ticket: {
          pageId: report!.pageId,
          place: { threadId: address.worker.threadId },
          parentWorkId: target.attempt.workId,
        },
      });
      expect(input!.ticket.workId).not.toBe(f.original.attempt.workId);
      f.provider.complete(f.copy.submissionId, "두 파일에서 별도 영문 예시를 찾지 못했습니다.");
      expect(await f.again()(f.copy, f.provider.host)).toEqual({ status: "reported" });
      expect(await f.again()(f.copy, f.provider.host)).toEqual({ status: "reported" });
      expect(f.results()).toBe(old);
      expect(JSON.parse(String(f.saved()?.result))).toMatchObject({
        pageId: report!.pageId,
        previousResultBlockId: report!.blockId,
        submissionId: f.copy.submissionId,
        report: { turnId: input!.turnId, text: "두 파일에서 별도 영문 예시를 찾지 못했습니다." },
      });
      expect(f.count()).toBe(1);
    } finally {
      call.close();
    }
  });
  it("rebuilds the fixture in a new location and releases the instruction only after a verified restoration of the same thread", async () => {
    const f = setup(),
      s = f.provider.state();
    chmodSync(f.path, 0o700);
    rmSync(f.path, { recursive: true });
    s.route = "restored";
    s.place.terminal = "term_reopened";
    s.place.incarnationId = "new-incarnation";
    s.workspace = join(dir, "restored-material");
    f.provider.set(s);
    expect(await f.run(f.copy, f.provider.host)).toEqual({
      status: "cannot-resume-original",
      missing: "workspace",
      next: "offer-new-conversation",
    });
    expect(f.saved()?.reservation).toBeNull();
    expect(f.provider.bodyReads()).toBe(0);
    materialize(s.workspace);
    const locate = vi.spyOn(f.provider.host, "locate");
    expect(await f.again()(f.copy, f.provider.host)).toEqual({ status: "continued" });
    expect(locate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        threadId: f.original.threadId,
        resultBlockId: f.original.result.blockId,
        resultTurnId: f.original.result.turnId,
      }),
    );
    expect(JSON.stringify(locate.mock.calls)).not.toContain(f.copy.text);
    expect(JSON.stringify(locate.mock.calls)).not.toContain(f.original.result.text);
    expect(await f.provider.host.input(f.copy.submissionId)).toMatchObject({
      ticket: {
        place: { route: "restored", terminal: "term_reopened", threadId: f.original.threadId },
      },
    });
  });
  it.each([
    "busy",
    "started_fresh",
    "reopened",
    "missing-thread",
    "identity",
    "policy",
    "files",
    "file-content",
    "target-turn",
    "target-result",
    "receipt",
    "attempt",
    "account",
    "host",
    "terminal",
  ])("withholds the body for %s", async (reason) => {
    const f = setup(),
      s = f.provider.state();
    let status = "cannot-resume-original";
    if (
      reason === "busy" ||
      reason === "started_fresh" ||
      reason === "reopened" ||
      reason === "missing-thread"
    )
      s.route = reason;
    if (reason === "busy") status = "waiting-for-idle";
    if (reason === "identity") s.place.threadId = "other";
    if (reason === "attempt") s.place.originAttempt.attemptId = "other-attempt";
    if (reason === "receipt") s.place.originReceipt.dispatchId = "ctx_other";
    if (reason === "account") s.place.environment.providerAccount = "other";
    if (reason === "host") s.place.hostId = "other-host";
    if (reason === "terminal") s.place.incarnationId = "replaced";
    if (reason === "policy") s.place.environment.effectivePermissions = "network-enabled";
    if (reason === "files") {
      chmodSync(f.path, 0o700);
      writeFileSync(join(f.path, "extra.txt"), "unexpected");
      chmodSync(f.path, 0o500);
    }
    if (reason === "file-content") {
      const help = join(f.path, "help.txt");
      chmodSync(help, 0o600);
      writeFileSync(help, files.help + "different");
      chmodSync(help, 0o400);
    }
    if (reason === "target-turn") {
      s.place.headTurnId = "intervening";
      status = "target-changed";
    }
    if (reason === "target-result") {
      s.place.result.text = "edited";
      status = "target-changed";
    }
    f.provider.set(s);
    const locate = vi.spyOn(f.provider.host, "locate");
    const send = vi.spyOn(f.provider.host, "acceptIfCurrent");
    expect(await f.run(f.copy, f.provider.host)).toMatchObject({ status });
    expect(JSON.stringify(locate.mock.calls)).not.toContain(f.copy.text);
    expect(send).not.toHaveBeenCalled();
    expect(f.count()).toBe(0);
    expect(f.provider.bodyReads()).toBe(0);
    expect(JSON.parse(String(f.saved()?.copy))).toEqual(f.copy);
  });
  it("compares the live head again before reading any body and rechecks a submission that was waiting behind an active turn", async () => {
    const f = setup(),
      s = f.provider.state();
    s.route = "busy";
    f.provider.set(s);
    expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "waiting-for-idle" });
    s.route = "idle";
    f.provider.set(s);
    const receive = f.provider.host.acceptIfCurrent;
    vi.spyOn(f.provider.host, "acceptIfCurrent").mockImplementationOnce((ticket, body) => {
      const changed = f.provider.state();
      changed.place.headTurnId = "another-completed-turn";
      f.provider.set(changed);
      return receive(ticket, body);
    });
    expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "target-changed" });
    expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "target-changed" });
    expect(f.count()).toBe(0);
    expect(f.provider.bodyReads()).toBe(0);
  });
  it("resumes the original open Work once when its busy conversation becomes idle at the same result", async () => {
    const f = setup(undefined, false);
    const state = f.provider.state();
    f.provider.set({ ...state, route: "busy" });
    expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "waiting-for-idle" });
    f.provider.set({ ...state, route: "idle" });
    expect(await f.again()(f.copy, f.provider.host)).toEqual({ status: "continued" });
    expect(await f.again()(f.copy, f.provider.host)).toEqual({ status: "continued" });
    expect(f.saved()?.work_id).toBe(f.original.attempt.workId);
    expect(f.provider.bodyReads()).toBe(1);
    expect(f.count()).toBe(1);
  });
  it("recovers a reservation committed before contacting the input owner only after positive non-consumption evidence", async () => {
    const f = setup(),
      host = f.provider.host;
    let nativeCalls = 0;
    const send = host.acceptIfCurrent;
    const interrupted = {
      ...host,
      acceptIfCurrent: async () => {
        throw Error("Controller stopped before the native call");
      },
    };
    expect(await f.run(f.copy, interrupted)).toEqual({ status: "delivery-pending" });
    expect(f.saved()?.reservation).toBeTypeOf("string");
    expect(f.count()).toBe(0);
    const unknown = { ...host, unconsumedAt: async () => undefined, acceptIfCurrent: vi.fn(send) };
    expect(await f.again()(f.copy, unknown)).toEqual({ status: "delivery-pending" });
    expect(unknown.acceptIfCurrent).not.toHaveBeenCalled();
    const recovery = {
      ...host,
      acceptIfCurrent: async (...args: Parameters<typeof send>) => {
        nativeCalls++;
        return send(...args);
      },
    };
    expect(await f.again()(f.copy, recovery)).toEqual({ status: "continued" });
    expect(await f.again()(f.copy, recovery)).toEqual({ status: "continued" });
    expect(nativeCalls).toBe(1);
    expect(f.count()).toBe(1);
  });
  it("does not retransmit after the native commit when both the acknowledgement and the input query were lost", async () => {
    const f = setup(),
      host = f.provider.host;
    const send = vi.fn<typeof host.acceptIfCurrent>(async (...args) => {
      await host.acceptIfCurrent(...args);
      throw Error("Acknowledgement lost");
    });
    const hidden = { ...host, acceptIfCurrent: send, input: async () => undefined };
    expect(await f.run(f.copy, hidden)).toEqual({ status: "delivery-pending" });
    expect(await f.again()(f.copy, hidden)).toEqual({ status: "delivery-pending" });
    expect(await f.again()(f.copy, { ...host, acceptIfCurrent: send })).toEqual({
      status: "continued",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.count()).toBe(1);
  });
  it("holds a malformed timestamp, answer or unauthorized submission and processes the following valid submission", async () => {
    const f = setup();
    for (const patch of [
      { createdAt: "tomorrow" },
      { editedAt: "2026-01-01T12:00:00.123456Z" },
      { createdAt: "2026-02-30T00:00:00Z" },
      { pageId: id(30) },
      { kind: "답변 제출" },
      { kind: "권한 승인" },
      { submitter: { kind: "person", userId: id(31) } },
    ]) {
      expect(await f.run({ ...f.copy, ...patch }, f.provider.host)).toEqual({ status: "held" });
    }
    expect(f.saved()).toBeUndefined();
    expect(await f.run(f.copy, f.provider.host)).toEqual({ status: "continued" });
    expect(f.count()).toBe(1);
  });
  it("keeps independent submission copies, stale versions and conflicting duplicates out of the accepted input", async () => {
    const f = setup(),
      host = f.provider.host;
    const old = { ...f.copy, submissionId: id(67), instructionVersion: 2 };
    expect(await f.run(old, host)).toEqual({ status: "target-changed" });
    const results = await Promise.all([f.run(f.copy, host), f.again()(f.copy, host)]);
    expect(results.some((r) => r.status === "continued")).toBe(true);
    expect(await f.run({ ...f.copy, text: "other" }, host)).toEqual({ status: "held" });
    const second = { ...f.copy, submissionId: id(68), text: "다음 지시" };
    expect(await f.run(second, host)).toEqual({ status: "waiting-for-idle" });
    f.provider.complete(f.copy.submissionId, "보고");
    expect(await f.run(second, host)).toEqual({ status: "target-changed" });
    expect(JSON.parse(String(f.saved(old.submissionId)?.copy))).toEqual(old);
    expect(JSON.parse(String(f.saved(second.submissionId)?.copy))).toEqual(second);
    expect(f.count()).toBe(1);
  });
  it("withholds a report for a different turn and preserves the original completion", async () => {
    const f = setup(),
      host = f.provider.host,
      original = f.results();
    expect(await f.run(f.copy, host)).toEqual({ status: "continued" });
    const wrong = {
      ...host,
      report: async () => ({
        completed: true as const,
        role: "assistant" as const,
        threadId: "foreign",
        turnId: "foreign",
        submissionId: f.copy.submissionId,
        text: "unrelated",
      }),
    };
    expect(await f.run(f.copy, wrong)).toEqual({ status: "held" });
    expect(f.saved()?.result).toBeNull();
    expect(f.results()).toBe(original);
  });
});
