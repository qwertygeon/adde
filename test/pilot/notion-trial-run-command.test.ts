import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { directiveFixture } from "./fixtures/phone-directive.js";
import {
  confirmation,
  fixture as phoneFixture,
  target as phoneTarget,
} from "./fixtures/phone-answer.js";
import {
  serveScopeStdio,
  waitForScopeController,
  scopeToolName,
} from "../../src/pilot/notion-orca/trial-scope-mcp.mjs";
import { scopePaths } from "../../src/pilot/notion-orca/trial-scope-channel.js";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { notionTrialRunCommand } from "../../scripts/notion-trial-run.js";
import { notionTrialWatchCommand } from "../../scripts/notion-trial-watch.js";
import { compareExample } from "../../src/pilot/notion-orca/comparison.js";
import {
  lookupTrialDispatch,
  readTrialDispatch,
  readTrialScopeCall,
  readTrialFollowUpReport,
  readTrialReservedAnswer,
  startTrialDispatch,
} from "../../src/pilot/notion-orca/trial-dispatch.js";
import {
  publishNotionTrialResult,
  reconcileNotionTrialQuestion,
  recoverNotionTrialPublication,
} from "../../src/pilot/notion-orca/trial-publish.js";
import { trialScopeQuestion } from "../../src/pilot/notion-orca/orca.js";
import { TrialDispatchError } from "../../src/pilot/notion-orca/trial-dispatch-outcome.js";
import { runNotionTrial, readPublishedTrialRecord } from "../../src/pilot/notion-orca/trial-run.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { answerRollout } from "./fixtures/answer-rollout.js";
import { readNotionTrialReadiness } from "../../src/pilot/notion-orca/trial-readiness.js";
import { readTrialAnswer, trialScopeAnswer } from "../../src/pilot/notion-orca/trial-answer.js";
import {
  closeTrialTerminal,
  prepareTrialTerminal,
  requireEmptyTrialHost,
  TrialTerminalError,
} from "../../src/pilot/notion-orca/trial-terminal.js";
import { verifyTrialRecoverySources } from "../../src/pilot/notion-orca/trial-terminal-recovery.js";
import {
  acquireTrialWorktree,
  readTrialRecoveryHost,
  readTrialWorktree,
  releaseTrialWorktree,
} from "../../src/pilot/notion-orca/trial-worktree.js";

vi.mock("../../src/pilot/notion-orca/trial-terminal-recovery.js", () => ({
  verifyTrialRecoverySources: vi.fn(),
}));

vi.mock("../../src/pilot/notion-orca/trial-dispatch.js", () => ({
  lookupTrialDispatch: vi.fn(),
  readTrialDispatch: vi.fn(),
  readTrialScopeCall: vi.fn(),
  readTrialFollowUpReport: vi.fn(),
  readTrialReservedAnswer: vi.fn(),
  startTrialDispatch: vi.fn(),
}));
vi.mock("../../src/pilot/notion-orca/trial-publish.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/notion-orca/trial-publish.js")>()),
  publishNotionTrialResult: vi.fn(),
  recoverNotionTrialPublication: vi.fn(),
  reconcileNotionTrialQuestion: vi.fn(),
}));
vi.mock("../../src/pilot/notion-orca/trial-answer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/notion-orca/trial-answer.js")>()),
  readTrialAnswer: vi.fn(),
}));
vi.mock("../../src/pilot/notion-orca/trial-readiness.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/notion-orca/trial-readiness.js")>()),
  readNotionTrialReadiness: vi.fn(),
}));
vi.mock("../../src/pilot/notion-orca/trial-terminal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/notion-orca/trial-terminal.js")>()),
  prepareTrialTerminal: vi.fn(),
  requireEmptyTrialHost: vi.fn(),
  closeTrialTerminal: vi.fn(),
}));
vi.mock("../../src/pilot/notion-orca/trial-worktree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/pilot/notion-orca/trial-worktree.js")>()),
  readTrialRecoveryHost: vi.fn(),
  acquireTrialWorktree: vi.fn(),
  readTrialWorktree: vi.fn(),
  releaseTrialWorktree: vi.fn(),
}));

const projectName = "notion-orca-pilot";
const handle = "term_trial-fixture";
const incarnationId = "fixture-incarnation";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const binding = {
  submissionId: id(3),
  pageId: id(4),
  authorizedUserId: id(5),
  instruction: { goal: "Compare", constraints: "Fixture only", completion: "Both lines" },
  confirmationNotBefore: "2026-12-01T11:01:00Z",
};
const ready = {
  status: "ready",
  resultBlockId: id(6),
  confirmationCommentId: id(7),
} as const;

let dir: string | undefined;
let fixture: string | undefined;

afterEach(async () => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (fixture) await chmod(fixture, 0o700);
  if (dir) await rm(dir, { recursive: true, force: true });
  fixture = undefined;
  dir = undefined;
});

async function commandFixture(prefix = ".adde-notion-run-command-") {
  const dependencies = await realpath(new URL("../../node_modules/", import.meta.url));
  dir = await mkdtemp(join(dependencies, prefix));
  const project = join(dir, "projects", projectName);
  const account = join(dir, "codex");
  fixture = join(dir, "worker-fixture");
  const state = join(project, "live-trial");
  const terminalFile = join(state, "prepared-terminal.json");
  const pausedFile = join(state, "preflight-paused.json");
  await mkdir(project, { recursive: true, mode: 0o700 });
  await mkdir(account, { mode: 0o700 });
  await mkdir(fixture, { mode: 0o700 });
  const [guide, help] = await Promise.all(
    ["안내서.md", "help.txt"].map((name) =>
      readFile(new URL(`../../examples/notion-orca/${name}`, import.meta.url), "utf8"),
    ),
  );
  if (guide === undefined || help === undefined) throw new Error("Missing example fixture.");
  await writeFile(join(fixture, "안내서.md"), guide, { mode: 0o400 });
  await writeFile(join(fixture, "help.txt"), help, { mode: 0o400 });
  await chmod(fixture, 0o500);
  await writeFile(
    join(project, ".env"),
    [
      "NOTION_TOKEN=fixture-only-token",
      `NOTION_INBOX_DATA_SOURCE_ID=${id(1)}`,
      `NOTION_WORK_DATA_SOURCE_ID=${id(2)}`,
    ].join("\n"),
    { mode: 0o600 },
  );
  await writeFile(join(project, "pilot-trial-binding.json"), JSON.stringify(binding), {
    mode: 0o600,
  });
  await writeFile(join(project, "pilot-trial-workspace.json"), JSON.stringify(fixture), {
    mode: 0o600,
  });
  vi.stubEnv("ADDE_HOME", dir);
  vi.stubEnv("CODEX_HOME", account);
  const http = vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected network request.");
  });
  vi.stubGlobal("fetch", http);

  const hostPath = join(dir, "mock-host");
  const hostId = `repo-fixture::${hostPath}`;
  const host = { id: hostId, path: hostPath, selector: `id:${hostId}` };
  const evidence = compareExample({ id: fixture, guide, help });
  if (!evidence) throw new Error("Invalid example fixture.");
  return {
    state,
    account,
    fixture,
    workspace: { id: fixture, guide, help },
    terminalFile,
    pausedFile,
    http,
    host,
    hostId,
    evidence,
  };
}

it("preserves a pre-dispatch pause across a failed recheck and dispatches the same attempt once", async () => {
  const { state, fixture, terminalFile, pausedFile, http, host, hostId, evidence } =
    await commandFixture();

  const readiness = vi.mocked(readNotionTrialReadiness);
  const acquire = vi.mocked(acquireTrialWorktree);
  const prepare = vi.mocked(prepareTrialTerminal);
  const dispatch = vi.mocked(startTrialDispatch);
  readiness
    .mockResolvedValueOnce(ready)
    .mockRejectedValueOnce(new Error("Transient final readiness failure."))
    .mockRejectedValueOnce(new Error("Transient recovery readiness failure."))
    .mockResolvedValue(ready);
  acquire.mockResolvedValue(host);
  prepare
    .mockImplementationOnce(async (_workspace, options) => {
      await options.onCreated?.(handle, incarnationId);
      return handle;
    })
    .mockResolvedValueOnce(handle);
  dispatch.mockImplementation(async (_dir, _workspace, _terminal, attempt) => {
    await expect(readFile(pausedFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    return {
      dispatchKey: attempt.dispatchKey,
      runId: "fixture-run",
      taskId: "fixture-task",
      dispatchId: "fixture-dispatch",
    };
  });
  vi.mocked(readTrialDispatch).mockImplementation(
    async (_dir, _workspace, _account, attempt, receipt) => ({
      binding: attempt,
      receipt,
      evidence,
    }),
  );
  vi.mocked(publishNotionTrialResult).mockResolvedValue({
    status: "published",
    resultBlockId: ready.resultBlockId,
    patch: "acknowledged",
  });
  vi.mocked(readTrialWorktree).mockResolvedValueOnce(host).mockResolvedValue(undefined);
  vi.mocked(closeTrialTerminal).mockResolvedValue(undefined);
  vi.mocked(releaseTrialWorktree).mockResolvedValue("removed");

  const write = vi.fn();
  const run = () => notionTrialRunCommand(["--project", projectName], write);
  expect(await run()).toBe(1);
  expect(write).toHaveBeenCalledWith('{"stage":"readiness-recheck","status":"preflight-paused"}');
  expect(dispatch).not.toHaveBeenCalled();
  expect(readiness).toHaveBeenCalledTimes(2);
  const prepared = await readFile(terminalFile, "utf8");
  const paused = await readFile(pausedFile, "utf8");
  const key = acquire.mock.calls[0]?.[2];
  expect(key).toBeTypeOf("string");
  expect(JSON.parse(prepared)).toEqual({ key, hostId, handle, incarnationId });
  expect(JSON.parse(paused)).toEqual({ key, ready, stage: "readiness-recheck" });

  write.mockClear();
  expect(await run()).toBe(1);
  expect(write).toHaveBeenCalledWith('{"status":"dispatch-uncertain"}');
  expect(readiness).toHaveBeenCalledTimes(3);
  expect(dispatch).not.toHaveBeenCalled();
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(await readFile(pausedFile, "utf8")).toBe(paused);
  expect(await readFile(terminalFile, "utf8")).toBe(prepared);

  write.mockClear();
  expect(await run()).toBe(0);
  expect(write).toHaveBeenLastCalledWith('{"status":"published"}');
  expect(acquire.mock.calls.map((call) => call[2])).toEqual([key, key]);
  expect(prepare).toHaveBeenNthCalledWith(
    2,
    fixture,
    expect.objectContaining({
      host,
      resumeHandle: handle,
      resumeIncarnationId: incarnationId,
    }),
  );
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(
    state,
    fixture,
    handle,
    expect.objectContaining({ dispatchKey: key }),
    binding.instruction,
    hostId,
  );
  await expect(readFile(pausedFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(terminalFile, "utf8")).toBe(prepared);

  // A released checkout can still have an owned branch. Report pending and retry
  // branch cleanup on replay without opening the terminal or publishing again.
  vi.mocked(releaseTrialWorktree).mockResolvedValueOnce("pending");
  expect(await run()).toBe(1);
  expect(write).toHaveBeenLastCalledWith('{"status":"published","cleanup":"pending"}');
  expect(await run()).toBe(0);
  expect(releaseTrialWorktree).toHaveBeenCalledTimes(3);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(closeTrialTerminal).toHaveBeenCalledExactlyOnceWith(host, handle, incarnationId);
  expect(lookupTrialDispatch).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it("keeps an unsent copy, recovers a lost send from the original account journal and publishes the same result once through the CLI", async () => {
  const { state, account, http, host, workspace, evidence } = await commandFixture();
  const questionBlockId = id(8);
  vi.mocked(readNotionTrialReadiness).mockResolvedValue({ ...ready, questionBlockId });
  vi.mocked(acquireTrialWorktree).mockResolvedValue(host);
  vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, options) => {
    await options.onCreated?.(handle, incarnationId);
    return handle;
  });
  vi.mocked(startTrialDispatch).mockImplementation(
    async (_dir, _workspace, _terminal, attempt) => ({
      dispatchKey: attempt.dispatchKey,
      runId: "run_fixture",
      taskId: "task_fixture",
      dispatchId: "ctx_fixture",
    }),
  );
  vi.mocked(readTrialDispatch).mockImplementation(
    async (_dir, _workspace, _account, binding, receipt) => ({
      kind: "question",
      question: trialScopeQuestion,
      binding,
      receipt,
      hostId: host.id,
      terminal: handle,
      incarnationId,
      threadId: "thread-fixture",
      turnId: "turn-fixture",
    }),
  );
  const reconcile = vi.mocked(reconcileNotionTrialQuestion);
  reconcile
    .mockImplementationOnce(async (_config, _target, reserve) => {
      if (!reserve?.()) throw Error("Expected the first reservation");
      return { status: "question-open" };
    })
    .mockResolvedValue({ status: "question-open" });
  const write = vi.fn();
  const run = () => notionTrialRunCommand(["--project", projectName], write);
  expect(await run()).toBe(0);
  expect(write.mock.calls).toEqual([['{"stage":"dispatching"}'], ['{"status":"question-open"}']]);
  write.mockClear();
  vi.stubEnv("CODEX_HOME", join(account, "unavailable"));
  vi.mocked(readTrialAnswer).mockImplementation(async (_config, target) => ({
    status: "verified",
    answer: {
      submissionId: id(12),
      pageId: binding.pageId,
      questionKey: target.question.key,
      version: 1,
      text: trialScopeAnswer,
      createdAt: "2026-12-02T00:00:00Z",
      editedAt: "2026-12-02T00:00:00Z",
      submitter: { kind: "person", userId: binding.authorizedUserId },
    },
  }));
  expect(await run()).toBe(1);
  expect(await run()).toBe(1);
  expect(write.mock.calls).toEqual([
    ['{"status":"answer-not-delivered"}'],
    ['{"status":"answer-not-delivered"}'],
  ]);
  expect(readTrialAnswer).toHaveBeenCalledTimes(1);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(reconcile.mock.calls[0]?.[1]).toMatchObject({
    binding,
    confirmationCommentId: ready.confirmationCommentId,
    resultBlockId: ready.resultBlockId,
    questionBlockId,
  });
  expect(reconcile.mock.calls[1]?.[1]).toEqual(reconcile.mock.calls[0]?.[1]);
  expect(reconcile.mock.calls[1]?.[2]).toBeUndefined();
  expect(startTrialDispatch).toHaveBeenCalledTimes(1);
  expect(readTrialDispatch).toHaveBeenCalledTimes(1);
  expect(lookupTrialDispatch).not.toHaveBeenCalled();
  expect(closeTrialTerminal).not.toHaveBeenCalled();
  expect(releaseTrialWorktree).not.toHaveBeenCalled();
  expect(publishNotionTrialResult).not.toHaveBeenCalled();
  expect(readTrialFollowUpReport).not.toHaveBeenCalled();
  expect(readTrialReservedAnswer).not.toHaveBeenCalled();

  // Only the injected sender can make this reservation. Its reply and subsequent lookup are lost.
  const worker = reconcile.mock.calls[0]![1].question.worker;
  const send = vi.fn<
    NonNullable<Parameters<typeof runNotionTrial>[0]["answerTransport"]>["sendIfWaiting"]
  >(async (original) => {
    expect(original).toEqual(worker);
    throw Error("Synthetic lost acknowledgement");
  });
  expect(
    await runNotionTrial({
      config: { token: "fixture-only-token", inboxId: id(1), workId: id(2) },
      binding,
      workspace,
      storePath: join(state, "trial.sqlite"),
      start: vi.fn(),
      read: vi.fn(),
      http,
      answerTransport: { observe: async () => ({ worker, nextTurn: null }), sendIfWaiting: send },
    }),
  ).toEqual({ status: "answer-delivery-pending" });
  const input = send.mock.calls[0]![1];
  const nextTurn = {
    parentTurnId: worker.turnId,
    turnId: "resumed-turn",
    role: "user" as const,
    input,
  };
  const dispatch = await vi.importActual<
    typeof import("../../src/pilot/notion-orca/trial-dispatch.js")
  >("../../src/pilot/notion-orca/trial-dispatch.js");
  const inspect = vi.fn(async (args: string[]) => {
    if (args.join(" ") === "orchestration worker-show --dispatch ctx_fixture")
      return { ...worker.receipt, workspace: host.id, terminal: handle, state: "ready" };
    if (args.join(" ") === "terminal show --terminal " + handle)
      return { terminal: { executionHostId: "local", worktreeId: host.id, handle, incarnationId } };
    throw Error("Unexpected Orca command");
  });
  vi.mocked(readTrialReservedAnswer).mockImplementation((dir, path, home, question, storedInput) =>
    dispatch.readTrialReservedAnswer(dir, path, home, question, storedInput, inspect),
  );
  vi.mocked(readTrialFollowUpReport).mockImplementation((dir, path, home, delivery) =>
    dispatch.readTrialFollowUpReport(dir, path, home, delivery, inspect),
  );

  vi.stubEnv("CODEX_HOME", account);
  const sessions = join(account, "sessions"),
    journal = join(sessions, "original.jsonl");
  await mkdir(sessions, { mode: 0o700 });
  await writeFile(
    join(state, "orca-dispatch-intent.json"),
    JSON.stringify({
      key: worker.binding.dispatchKey,
      run: worker.receipt.runId,
      workspace: workspace.id,
      hostId: host.id,
      terminal: handle,
    }),
    { mode: 0o600, flag: "wx" },
  );
  const db = openWorkflowDatabase(await import("node:sqlite"), join(account, "state_5.sqlite"));
  try {
    db.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT, cwd TEXT)");
    db.prepare("INSERT INTO threads VALUES (?,?,?)").run(worker.threadId, journal, workspace.id);
  } finally {
    db.close();
  }
  const question = JSON.stringify({
    kind: "question",
    key: worker.binding.dispatchKey,
    question: worker.question,
  });
  const records = [
    {
      type: "session_meta",
      payload: { id: worker.threadId, session_id: worker.threadId, cwd: workspace.id },
    },
    { type: "event_msg", payload: { type: "task_started", turn_id: worker.turnId } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: dispatch.trialWorkerSpec(worker.binding, binding.instruction),
          },
        ],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: question }],
      },
    },
    {
      type: "event_msg",
      payload: { type: "task_complete", turn_id: worker.turnId, last_agent_message: question },
    },
  ];
  const snapshot = (events: unknown[]) =>
    writeFile(journal, [...records, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n", {
      mode: 0o600,
    });
  const persisted = async () => {
    const db = openWorkflowDatabase(await import("node:sqlite"), join(state, "trial.sqlite"), {
      readOnly: true,
    });
    try {
      return db
        .prepare(
          "SELECT send_reserved,observed,publication FROM notion_trial_answer JOIN notion_trial USING(trial)",
        )
        .get();
    } finally {
      db.close();
    }
  };
  const { start, raw, legacy, final, complete } = answerRollout({ worker, nextTurn }, evidence);
  await snapshot([start, raw]);
  expect(await run()).toBe(1);
  expect(write).toHaveBeenLastCalledWith('{"status":"answer-delivery-pending"}');
  expect(await persisted()).toEqual({ send_reserved: 1, observed: null, publication: null });
  await snapshot([
    start,
    raw,
    { ...legacy, payload: { ...legacy.payload, message: "a different input" } },
  ]);
  expect(await run()).toBe(1);
  expect(write).toHaveBeenLastCalledWith('{"status":"held","reason":"answer-conflict"}');
  expect(await persisted()).toEqual({ send_reserved: 1, observed: null, publication: null });
  expect(readTrialFollowUpReport).not.toHaveBeenCalled();
  expect(publishNotionTrialResult).not.toHaveBeenCalled();
  await snapshot([start, raw, legacy, final, complete]);
  vi.mocked(readTrialFollowUpReport).mockImplementationOnce(async (dir, path, home, delivery) => {
    await snapshot([
      start,
      raw,
      legacy,
      final,
      complete,
      { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
    ]);
    return dispatch.readTrialFollowUpReport(dir, path, home, delivery, inspect);
  });
  expect(await run()).toBe(1);
  expect(write).toHaveBeenLastCalledWith('{"status":"held","reason":"report-invalid"}');
  expect(JSON.parse(String((await persisted())?.observed))).toEqual({ worker, nextTurn });
  expect((await persisted())?.publication).toBeNull();
  expect(publishNotionTrialResult).not.toHaveBeenCalled();
  await snapshot([start, raw, legacy, final, complete]);
  vi.mocked(publishNotionTrialResult).mockResolvedValue({
    status: "published",
    resultBlockId: ready.resultBlockId,
    patch: "acknowledged",
  });
  vi.mocked(readTrialWorktree).mockResolvedValueOnce(host).mockResolvedValue(undefined);
  vi.mocked(releaseTrialWorktree).mockResolvedValue("removed");
  write.mockClear();
  expect(await run()).toBe(0);
  expect(await run()).toBe(0);
  expect(write.mock.calls).toEqual([['{"status":"published"}'], ['{"status":"published"}']]);
  expect(readTrialReservedAnswer).toHaveBeenCalledTimes(3);
  expect(readTrialReservedAnswer).toHaveBeenLastCalledWith(
    state,
    workspace.id,
    account,
    worker,
    input,
  );
  expect(readTrialFollowUpReport).toHaveBeenCalledTimes(2);
  expect(readTrialFollowUpReport).toHaveBeenLastCalledWith(state, workspace.id, account, {
    worker,
    nextTurn,
  });
  expect(JSON.parse(String((await persisted())?.observed))).toEqual({ worker, nextTurn });
  expect(publishNotionTrialResult).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({
      resultBlockId: ready.resultBlockId,
      acceptedReport: expect.objectContaining({
        followUp: { delivery: { worker, nextTurn }, scope: trialScopeAnswer },
      }),
    }),
    undefined,
  );
  expect(startTrialDispatch).toHaveBeenCalledTimes(1);
  expect(readTrialDispatch).toHaveBeenCalledTimes(1);
  expect(lookupTrialDispatch).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(closeTrialTerminal).toHaveBeenCalledExactlyOnceWith(host, handle, incarnationId);
  expect(http).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps the published plain trial and handles a late phone reply in the scoped foreground, direct comment %s",
  async (strict) => {
    const f = await commandFixture(),
      root = join(f.state, ".."),
      scopedDir = join(root, "live-scope-trial");
    const oldBinding = { ...binding, pageId: id(71), submissionId: id(72) };
    await writeFile(join(root, "pilot-trial-binding.json"), JSON.stringify(oldBinding), {
      mode: 0o600,
    });
    await mkdir(f.state, { mode: 0o700 });
    const storePath = join(f.state, "trial.sqlite"),
      config = { token: "fixture", inboxId: id(1), workId: id(2) };
    const prior = await runNotionTrial({
      config,
      binding: oldBinding,
      workspace: f.workspace,
      storePath,
      readiness: async () => ready,
      start: async (a) => ({
        dispatchKey: a.dispatchKey,
        runId: "run_old",
        taskId: "task_old",
        dispatchId: "ctx_old",
      }),
      read: async (a, r) => ({ binding: a, receipt: r, evidence: f.evidence }),
      publish: async () => ({
        status: "published",
        resultBlockId: ready.resultBlockId,
        patch: "acknowledged",
      }),
    });
    expect(prior).toEqual({ status: "published" });
    const originalBytes = await readFile(storePath);
    const folder = join(dir!, "second-fixture");
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, "안내서.md"), f.workspace.guide, { mode: 0o400 });
    await writeFile(join(folder, "help.txt"), f.workspace.help, { mode: 0o400 });
    await chmod(folder, 0o500);
    await writeFile(join(root, "pilot-scope-workspace.json"), JSON.stringify(folder), {
      mode: 0o600,
    });
    const selectedBinding = strict
      ? { ...binding, answerConfirmation: "direct-comment" as const }
      : binding;
    await writeFile(join(root, "pilot-scope-binding.json"), JSON.stringify(selectedBinding), {
      mode: 0o600,
    });
    const phone = phoneFixture();
    phone.state.items = [];
    if (strict) phone.state.comments = [];
    vi.stubGlobal("fetch", phone.http);
    const remote = await vi.importActual<
      typeof import("../../src/pilot/notion-orca/trial-answer.js")
    >("../../src/pilot/notion-orca/trial-answer.js");
    vi.mocked(readTrialAnswer).mockImplementation(remote.readTrialAnswer);
    const scopeReady = {
      status: "ready" as const,
      questionBlockId: phoneTarget.questionBlockId,
      resultBlockId: phoneTarget.resultBlockId,
      confirmationCommentId: phoneTarget.confirmationCommentId,
    };
    let confirmationChecks = 0;
    const awaiting = { status: "held", reason: "confirmation-required" } as const;
    const firstMismatch = {
      status: "held",
      reason: "confirmation-text-mismatch",
      mismatchCount: 1,
    } as const;
    const secondMismatch = { ...firstMismatch, mismatchCount: 2 };
    const waiting = [
      awaiting,
      awaiting,
      ...Array.from({ length: 10 }, () => firstMismatch),
      secondMismatch,
      secondMismatch,
    ];
    vi.mocked(readNotionTrialReadiness).mockImplementation(
      async () => waiting[confirmationChecks] ?? scopeReady,
    );
    vi.mocked(acquireTrialWorktree).mockResolvedValue(f.host);
    vi.mocked(readTrialWorktree).mockResolvedValue(undefined);
    vi.mocked(releaseTrialWorktree).mockResolvedValue("removed");
    const prepared = { providerAccount: "a".repeat(64), effectivePermissions: "b".repeat(64) };
    vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, opts) => {
      expect(opts.scope?.directory).toBe(scopedDir);
      await opts.onCreated?.(handle, incarnationId);
      await opts.onVerifiedProfile?.(prepared);
      return handle;
    });
    const real = await vi.importActual<
      typeof import("../../src/pilot/notion-orca/trial-dispatch.js")
    >("../../src/pilot/notion-orca/trial-dispatch.js");
    const input = new PassThrough(),
      output = new PassThrough(),
      msgs: Array<{
        id: number;
        result: { tools?: unknown[]; content?: unknown[]; _meta?: Record<string, unknown> };
      }> = [];
    output.on("data", (b: Buffer) => msgs.push(JSON.parse(b.toString())));
    const thread = "thread-scope",
      turn = "turn-scope",
      call = "call-scope";
    const sessionDir = join(f.account, "sessions"),
      journal = join(sessionDir, "scope.jsonl");
    await mkdir(sessionDir, { mode: 0o700 });
    const db = openWorkflowDatabase(await import("node:sqlite"), join(f.account, "state_5.sqlite"));
    db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT)");
    db.prepare("INSERT INTO threads VALUES(?,?,?)").run(thread, journal, folder);
    db.close();
    const entries: unknown[] = [],
      writeJournal = () =>
        writeFile(journal, entries.map((item) => JSON.stringify(item)).join("\n") + "\n", {
          mode: 0o600,
        });
    let key = "",
      server = "",
      stdio: Promise<void> | undefined;
    vi.mocked(startTrialDispatch).mockImplementation(
      async (_dir, _ws, _term, attempt, instruction, _host, selected) => {
        expect(selected).toBe(true);
        key = attempt.dispatchKey;
        const registration = scopePaths({ dispatchKey: key, directory: scopedDir });
        server = registration.name;
        phone.answer.properties.key.rich_text[0]!.text.content = key + "/scope";
        phone.answer.properties.key.rich_text[0]!.plain_text = key + "/scope";
        await writeFile(
          join(scopedDir, "orca-dispatch-intent.json"),
          JSON.stringify({
            key,
            run: "run_scope",
            workspace: folder,
            terminal: handle,
            hostId: f.host.id,
          }),
          { mode: 0o600 },
        );
        entries.push(
          { type: "session_meta", payload: { id: thread, session_id: thread, cwd: folder } },
          { type: "event_msg", payload: { type: "task_started", turn_id: turn } },
          {
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: real.trialWorkerSpec(attempt, instruction, true) },
              ],
            },
          },
        );
        await writeJournal();
        stdio = serveScopeStdio(input, output, (id, signal) =>
          waitForScopeController(registration.manifest, id, signal),
        );
        for (const msg of [
          { id: 11, method: "initialize", params: { protocolVersion: "2025-11-25" } },
          { method: "notifications/initialized" },
          { id: 12, method: "tools/list" },
          {
            id: 13,
            method: "tools/call",
            params: {
              name: scopeToolName,
              arguments: {},
              _meta: {
                callId: call,
                sessionId: thread,
                threadId: thread,
                "x-codex-turn-metadata": { turn_id: turn, private: "never forwarded" },
              },
            },
          },
        ])
          input.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
        return {
          dispatchKey: key,
          runId: "run_scope",
          taskId: "task_scope",
          dispatchId: "ctx_scope",
        };
      },
    );
    vi.mocked(readTrialScopeCall).mockImplementation((dir, ws, home, a, r, name, id) =>
      real.readTrialScopeCall(dir, ws, home, a, r, name, id, async (args) => {
        if (args[0] === "orchestration")
          return { ...r, workspace: f.host.id, terminal: handle, state: "ready" };
        return {
          terminal: { executionHostId: "local", worktreeId: f.host.id, handle, incarnationId },
        };
      }),
    );
    vi.mocked(reconcileNotionTrialQuestion).mockImplementation(
      async (_config, _target, reserve) => {
        if (reserve && !(await reserve())) return { status: "question-publication-pending" };
        return { status: "question-open" };
      },
    );
    vi.mocked(publishNotionTrialResult).mockResolvedValue({
      status: "published",
      resultBlockId: scopeReady.resultBlockId,
      patch: "acknowledged",
    });
    let ticks = 0,
      afterWire = 0,
      recorded = false;
    const write = vi.fn();
    try {
      vi.mocked(readNotionTrialReadiness).mockResolvedValueOnce({
        status: "held",
        reason: "binding-mismatch",
      });
      const waitOnConflict = vi.fn(async () => {
        throw Error("Unexpected polling of a conflicting binding");
      });
      expect(
        await notionTrialRunCommand(
          ["--project", projectName, "--scope-tool"],
          write,
          waitOnConflict,
        ),
      ).toBe(1);
      expect(write.mock.lastCall).toEqual(['{"status":"held","reason":"binding-mismatch"}']);
      expect(waitOnConflict).not.toHaveBeenCalled();
      write.mockClear();
      const code = await notionTrialRunCommand(
        ["--project", projectName, "--scope-tool"],
        write,
        async (waitMs) => {
          if (++ticks > 160) throw Error("Scoped command did not finish");
          const pending = waiting[confirmationChecks];
          if (pending) {
            expect(waitMs).toBe(30_000);
            expect(JSON.parse(write.mock.lastCall![0])).toMatchObject(pending);
            expect(acquireTrialWorktree).not.toHaveBeenCalled();
            expect(startTrialDispatch).not.toHaveBeenCalled();
            expect(phone.calls).toEqual([]);
            confirmationChecks++;
            return;
          }
          if (phone.calls.some((x) => x.startsWith("POST"))) phone.state.items = [phone.answer];
          if (strict && !phone.state.comments.length && phone.calls.includes("GET /v1/comments")) {
            expect(msgs.some((x) => x.id === 13)).toBe(false);
            expect(publishNotionTrialResult).not.toHaveBeenCalled();
            phone.state.comments = [confirmation()];
          }
          const frame = msgs.find((x) => x.id === 13);
          if (frame && !recorded) {
            expect(publishNotionTrialResult).not.toHaveBeenCalled();
            if (++afterWire >= 2) {
              expect(frame.result.content).toEqual([{ type: "text", text: "한국어 예시만" }]);
              const final = JSON.stringify({
                key,
                kind: "scope-report",
                scope: "한국어 예시만",
                ...f.evidence,
              });
              entries.push(
                {
                  type: "event_msg",
                  payload: {
                    type: "mcp_tool_call_end",
                    turn_id: turn,
                    call_id: call,
                    invocation: { server, tool: scopeToolName, arguments: {} },
                    result: { Ok: frame.result },
                  },
                },
                {
                  type: "response_item",
                  payload: {
                    type: "message",
                    role: "assistant",
                    phase: "final_answer",
                    content: [{ type: "output_text", text: final }],
                  },
                },
                {
                  type: "event_msg",
                  payload: { type: "task_complete", turn_id: turn, last_agent_message: final },
                },
              );
              await writeJournal();
              recorded = true;
            }
          }
          await delay(4);
        },
      );
      expect(code, JSON.stringify(write.mock.calls)).toBe(0);
      expect(write.mock.calls.slice(0, 5).map(([line]) => JSON.parse(line))).toEqual([
        awaiting,
        { ...firstMismatch, observedAt: expect.any(String) },
        { ...secondMismatch, observedAt: expect.any(String) },
        { status: "ready", observedAt: expect.any(String) },
        { stage: "dispatching" },
      ]);
      expect(msgs.find((x) => x.id === 12)?.result.tools).toHaveLength(1);
      expect(msgs.filter((x) => x.id === 13)).toHaveLength(1);
      expect(write).toHaveBeenCalledWith('{"status":"answer-delivery-pending"}');
      expect(vi.mocked(publishNotionTrialResult).mock.calls[0]?.[1]).toMatchObject({
        resultBlockId: scopeReady.resultBlockId,
        acceptedReport: { scopeCall: { callId: call, input: { text: "한국어 예시만" } } },
      });
      if (strict) {
        const p = vi.mocked(publishNotionTrialResult).mock.calls[0]![1];
        expect(p.confirmedAnswer).toMatchObject({
          submissionId: phone.answer.id,
          confirmation: {
            commentId: confirmation().id,
            questionBlockId: scopeReady.questionBlockId,
          },
          submitter: { kind: "person", userId: binding.authorizedUserId },
        });
        vi.mocked(recoverNotionTrialPublication)
          .mockResolvedValue({
            status: "published",
            resultBlockId: scopeReady.resultBlockId,
            patch: "uncertain",
          })
          .mockResolvedValueOnce({
            status: "publication-pending",
            reason: "unavailable-result-block",
            patch: "uncertain",
          });
        expect(await notionTrialRunCommand(["--project", projectName, "--scope-tool"], write)).toBe(
          1,
        );
        expect(write.mock.lastCall).toEqual([
          '{"status":"publication-pending","reason":"unavailable-result-block"}',
        ]);
        expect(vi.mocked(recoverNotionTrialPublication).mock.calls[0]?.[1]).toEqual(p);
      }
      expect(await notionTrialRunCommand(["--project", projectName, "--scope-tool"], write)).toBe(
        0,
      );
      expect(publishNotionTrialResult).toHaveBeenCalledTimes(1);
      expect(startTrialDispatch).toHaveBeenCalledTimes(1);
      const completed = await readPublishedTrialRecord(
        join(scopedDir, "trial.sqlite"),
        config,
        selectedBinding,
      );
      if (strict) {
        const recover = vi.fn<typeof recoverNotionTrialPublication>().mockResolvedValue({
          status: "publication-pending",
          reason: "unavailable-result-block",
          patch: "uncertain",
        });
        const start = vi.fn(),
          read = vi.fn(),
          publish = vi.fn();
        expect(
          await runNotionTrial({
            config,
            binding: selectedBinding,
            workspace: completed!.workspace,
            storePath: join(scopedDir, "trial.sqlite"),
            scope: { read: vi.fn(), channel: vi.fn() },
            start,
            read,
            publish,
            recover,
          }),
        ).toEqual({ status: "publication-pending", reason: "unavailable-result-block" });
        expect(recover.mock.calls[0]?.[1]).toEqual(completed!.publication);
        expect(start).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
      }
      const incoming = directiveFixture({
        publication: completed!.publication,
        text: completed!.text,
        resultVersion: 1,
      });
      vi.stubGlobal("fetch", incoming.http);
      expect(
        await notionTrialRunCommand(
          ["--project", projectName, "--scope-tool", "--additional-instructions"],
          write,
        ),
      ).toBe(0);
      expect(JSON.parse(write.mock.lastCall![0])).toMatchObject({
        status: "directives-checked",
        count: 1,
        dispositions: [{ status: "cannot-resume-original", missing: "workspace" }],
      });
      incoming.state.rows = [];
      expect(
        await notionTrialRunCommand(
          ["--project", projectName, "--additional-instructions", "--scope-tool"],
          write,
        ),
      ).toBe(0);
      const saved = openWorkflowDatabase(
        await import("node:sqlite"),
        join(scopedDir, "trial.sqlite"),
        { readOnly: true },
      );
      try {
        const record = saved
          .prepare("SELECT copy,disposition FROM notion_trial_directive_intake")
          .get();
        expect(JSON.parse(String(record?.copy)).text).toBe(incoming.body);
        expect(JSON.parse(String(record?.disposition)).missing).toBe("workspace");
        expect(
          saved.prepare("SELECT reservation FROM pilot_directive").get()?.reservation,
        ).toBeNull();
      } finally {
        saved.close();
      }
      expect(startTrialDispatch).toHaveBeenCalledTimes(1);
      expect(await readFile(storePath)).toEqual(originalBytes);
      if (strict) {
        const db = openWorkflowDatabase(
          await import("node:sqlite"),
          join(scopedDir, "trial.sqlite"),
        );
        try {
          expect(
            db
              .prepare(
                "UPDATE pilot_open_scope SET copy=json_set(copy, '$.answer.confirmation.commentId', ?) WHERE copy IS NOT NULL",
              )
              .run(id(99)).changes,
          ).toBe(1);
        } finally {
          db.close();
        }
        await expect(
          readPublishedTrialRecord(join(scopedDir, "trial.sqlite"), config, selectedBinding),
        ).rejects.toThrow();
        expect(await notionTrialRunCommand(["--project", projectName, "--scope-tool"], write)).toBe(
          1,
        );
        expect(startTrialDispatch).toHaveBeenCalledTimes(1);
        expect(publishNotionTrialResult).toHaveBeenCalledTimes(1);
      }
    } finally {
      input.end();
      await stdio;
      await chmod(folder, 0o700);
    }
  },
);

async function interruptedAttempt(scoped = false, prefix?: string) {
  const f = await commandFixture(prefix);
  const project = join(f.state, "..");
  const state = scoped ? join(project, "live-scope-trial") : f.state;
  const current = { ...ready, ...(scoped && { questionBlockId: id(8) }) };
  if (scoped) {
    await writeFile(join(project, "pilot-scope-binding.json"), JSON.stringify(binding), {
      mode: 0o600,
    });
    await writeFile(join(project, "pilot-scope-workspace.json"), JSON.stringify(f.fixture), {
      mode: 0o600,
    });
    await rm(join(project, "pilot-trial-binding.json"));
    await rm(join(project, "pilot-trial-workspace.json"));
  }
  const store = join(state, "trial.sqlite");
  await mkdir(state, { mode: 0o700 });
  vi.mocked(readNotionTrialReadiness).mockResolvedValue(current);
  const result = await runNotionTrial({
    config: { inboxId: id(1), workId: id(2), token: "synthetic" },
    binding,
    workspace: f.workspace,
    storePath: store,
    ...(scoped && { scope: { channel: vi.fn(), read: vi.fn() } }),
    read: vi.fn(),
    start: async () => {
      throw Error("Old controller stopped during terminal-create.");
    },
  });
  expect(result.status).toBe("dispatch-uncertain");
  const db = openWorkflowDatabase(await import("node:sqlite"), store, { readOnly: true });
  let key: string;
  try {
    key = JSON.parse(
      String(db.prepare("SELECT attempt FROM notion_trial").get()?.attempt),
    ).dispatchKey;
  } finally {
    db.close();
  }
  const selection = join(state, "before-dispatch-recovery.json");
  await writeFile(selection, JSON.stringify({ dispatchKey: key, providerAccount: f.account }), {
    mode: 0o600,
  });
  vi.mocked(readTrialRecoveryHost).mockResolvedValue({ host: f.host, createdAt: 1000 });
  vi.mocked(requireEmptyTrialHost).mockResolvedValue(undefined);
  vi.mocked(verifyTrialRecoverySources).mockResolvedValue({
    startup: { session: "synthetic", times: [1, 2, 3, 4] },
    provider: new Map(),
  });
  const write = vi.fn<(message: string) => void>();
  const run = (...flags: string[]) =>
    notionTrialRunCommand(
      ["--project", projectName, ...(scoped ? ["--scope-tool"] : []), ...flags],
      write,
      async () => {
        throw Error("End synthetic foreground poll.");
      },
    );
  return { ...f, state, store, key, selection, write, run, current };
}

it.each([
  "original",
  "unrecognized-target",
  "replaced-terminal",
  "changed-profile",
  "changed-confirmation",
] as const)(
  "binds a pending first dispatch to the approved scoped attempt on CLI restart: %s",
  async (boundary) => {
    const f = await interruptedAttempt(true);
    const scopeServer = scopePaths({ dispatchKey: f.key, directory: f.state }).name;
    const recorded = { key: f.key, hostId: f.hostId, handle, incarnationId };
    const proof = {
      providerAccount: "fixture-profile",
      effectivePermissions: "fixture-permissions",
    };
    const writeRecord = (name: string, data: unknown) =>
      writeFile(join(f.state, name), JSON.stringify(data), { mode: 0o600 });
    await writeRecord("orca-dispatch-intent.json", { key: f.key });
    await writeRecord("prepared-terminal.json", { ...recorded, scopeServer });
    await writeRecord("scope-profile.json", { ...recorded, ...proof });
    const verified = vi.fn();
    vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, opts) => {
      expect(opts).toMatchObject({
        host: f.host,
        resumeHandle: handle,
        resumeIncarnationId: incarnationId,
        requireVerifiedInventory: true,
      });
      await opts.onVerifiedProfile!({
        ...proof,
        ...(boundary === "changed-profile" && { effectivePermissions: "changed" }),
      });
      return handle;
    });
    if (boundary === "changed-confirmation")
      vi.mocked(readNotionTrialReadiness).mockResolvedValue({
        ...f.current,
        confirmationCommentId: id(99),
      });
    vi.mocked(lookupTrialDispatch).mockImplementation(
      async (_dir, _workspace, attempt, _inspect, recovery) => {
        expect(attempt.dispatchKey).toBe(f.key);
        expect(recovery).toMatchObject({ scope: true, instruction: binding.instruction });
        await recovery!.verify({
          terminal: handle,
          hostId: f.hostId,
          incarnationId: boundary === "replaced-terminal" ? "another" : incarnationId,
        });
        verified();
        throw new TrialDispatchError({
          outcome: "outcome-unknown",
          ...(boundary === "unrecognized-target"
            ? ({ code: "agent_unconfigured", detail: "target-agent-unrecognized" } as const)
            : ({ code: "runtime_timeout", dispatchId: "ctx_private-fixture" } as const)),
          requestId: id(96),
        });
      },
    );
    expect(await f.run()).toBe(1);
    if (boundary === "original" || boundary === "unrecognized-target") {
      expect(verified).toHaveBeenCalledOnce();
      expect(JSON.parse(f.write.mock.calls.at(-1)![0])).toEqual({
        status: "dispatch-uncertain",
        stage: "worker-start",
        reason: "outcome-unknown",
        ...(boundary === "unrecognized-target"
          ? { code: "agent_unconfigured", detail: "target-agent-unrecognized" }
          : { code: "runtime_timeout" }),
        recovery: "inspect-request",
      });
    } else {
      expect(verified).not.toHaveBeenCalled();
      expect(f.write).toHaveBeenLastCalledWith('{"status":"dispatch-uncertain"}');
    }
    expect(startTrialDispatch).not.toHaveBeenCalled();
    expect(acquireTrialWorktree).not.toHaveBeenCalled();
    const output = f.write.mock.calls.flat().join("\n");
    for (const secret of [f.key, id(96), "ctx_private-fixture", handle, binding.instruction.goal])
      expect(output).not.toContain(secret);
    expect(f.http).not.toHaveBeenCalled();
  },
);

it("checks the existing scoped attempt without launching, then reserves its first terminal and dispatches only once", async () => {
  const f = await interruptedAttempt(true);
  expect(await f.run()).toBe(1);
  expect(await f.run("--check-before-dispatch")).toBe(0);
  expect(f.write).toHaveBeenLastCalledWith('{"status":"before-dispatch-verified"}');
  expect(prepareTrialTerminal).not.toHaveBeenCalled();
  expect(acquireTrialWorktree).not.toHaveBeenCalled();
  expect(startTrialDispatch).not.toHaveBeenCalled();
  const created = join(f.state, "terminal-create-intent.json");
  await expect(readFile(created)).rejects.toMatchObject({ code: "ENOENT" });
  vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, opts) => {
    expect(opts.host).toEqual(f.host);
    expect(opts.requireEmptyHost).toBe(true);
    expect(opts.scope?.dispatchKey).toBe(f.key);
    await opts.beforeCreate!(f.account);
    expect(JSON.parse(await readFile(created, "utf8"))).toMatchObject({
      key: f.key,
      hostId: f.host.id,
      workspace: f.fixture,
    });
    await opts.onCreated!(handle, incarnationId);
    return handle;
  });
  vi.mocked(startTrialDispatch).mockImplementation(
    async (_dir, _workspace, _terminal, attempt) => ({
      dispatchKey: attempt.dispatchKey,
      runId: "fixture-run",
      taskId: "fixture-task",
      dispatchId: "fixture-dispatch",
    }),
  );
  // Stop at a held read of the issued worker rather than polling an outstanding report.
  vi.mocked(readTrialDispatch).mockImplementation(async () => {
    throw Error("Synthetic observation unavailable.");
  });
  await f.run("--recover-before-dispatch");
  expect(await f.run("--recover-before-dispatch")).toBe(1);
  expect(f.write).toHaveBeenLastCalledWith('{"status":"preflight-unavailable"}');
  expect(startTrialDispatch).toHaveBeenCalledExactlyOnceWith(
    f.state,
    f.fixture,
    handle,
    expect.objectContaining({ dispatchKey: f.key }),
    binding.instruction,
    f.host.id,
    true,
  );
  expect(prepareTrialTerminal).toHaveBeenCalledTimes(1);
  expect(acquireTrialWorktree).not.toHaveBeenCalled();
  expect(verifyTrialRecoverySources).toHaveBeenCalledTimes(3);
  expect(f.write.mock.calls.flat().join("\n")).not.toContain(f.key);
  expect(f.http).not.toHaveBeenCalled();
});

it("holds a lost create reply across restarts even when the child looks empty again", async () => {
  const f = await interruptedAttempt();
  vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, options) => {
    await options.beforeCreate!(f.account);
    throw new TrialTerminalError(
      "terminal-create",
      "synthetic sensitive detail",
      "orca-response-unavailable",
    );
  });
  expect(await f.run("--recover-before-dispatch")).toBe(1);
  expect(await f.run()).toBe(1);
  expect(f.write).toHaveBeenCalledWith(
    '{"stage":"terminal-create-uncertain","status":"preflight-paused"}',
  );
  expect(await f.run("--check-before-dispatch")).toBe(1);
  expect(await f.run("--recover-before-dispatch")).toBe(1);
  expect(prepareTrialTerminal).toHaveBeenCalledTimes(1);
  expect(startTrialDispatch).not.toHaveBeenCalled();
  expect(f.write.mock.calls.flat().join("\n")).not.toContain("sensitive detail");
});

it("cannot consume a recovery while another controller is checking the original attempt", async () => {
  const f = await interruptedAttempt();
  let entered!: () => void, release!: () => void;
  const checkingSources = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(verifyTrialRecoverySources).mockImplementationOnce(async () => {
    entered();
    await released;
    return { startup: { session: "synthetic", times: [1, 2, 3, 4] }, provider: new Map() };
  });
  const checking = f.run("--check-before-dispatch");
  await checkingSources;
  try {
    expect(await f.run("--recover-before-dispatch")).toBe(1);
    expect(f.write).toHaveBeenCalledWith(
      '{"stage":"preparation-lock","status":"preflight-paused"}',
    );
  } finally {
    release();
  }
  expect(await checking).toBe(0);
  expect(prepareTrialTerminal).not.toHaveBeenCalled();
  expect(startTrialDispatch).not.toHaveBeenCalled();
});

it.each([
  "orca-dispatch-intent.json",
  "prepared-terminal.json",
  "scope-profile.json",
  "terminal-create-intent.json",
])("preserves an existing or incomplete %s record on historical recovery", async (name) => {
  const f = await interruptedAttempt();
  const path = join(f.state, name);
  await writeFile(path, "partial record", { mode: 0o600 });
  expect(await f.run("--recover-before-dispatch")).toBe(1);
  expect(await readFile(path, "utf8")).toBe("partial record");
  expect(prepareTrialTerminal).not.toHaveBeenCalled();
  expect(startTrialDispatch).not.toHaveBeenCalled();
  expect(lookupTrialDispatch).not.toHaveBeenCalled();
});

it.each([
  "other attempt",
  "other account",
  "late change to confirmation",
  "live terminal",
  "incomplete history",
  "child replaced before create",
  "previously verified source replaced",
])("stops on %s before reserving the product request", async (variant) => {
  const f = await interruptedAttempt();
  switch (variant) {
    case "other attempt":
    case "other account":
      await writeFile(
        f.selection,
        JSON.stringify({
          dispatchKey: variant === "other attempt" ? "different" : f.key,
          providerAccount: variant === "other account" ? f.fixture : f.account,
        }),
      );
      break;
    case "late change to confirmation":
      vi.mocked(readNotionTrialReadiness)
        .mockResolvedValueOnce(f.current)
        .mockResolvedValue({ ...ready, confirmationCommentId: id(90) });
      break;
    case "live terminal":
      vi.mocked(requireEmptyTrialHost).mockRejectedValue(Error());
      break;
    case "incomplete history":
      vi.mocked(verifyTrialRecoverySources).mockRejectedValue(Error());
      break;
    case "previously verified source replaced":
      vi.mocked(verifyTrialRecoverySources).mockResolvedValueOnce({
        startup: { session: "other-synthetic", times: [1, 2, 3, 4] },
        provider: new Map(),
      });
      break;
    case "child replaced before create":
      vi.mocked(readTrialRecoveryHost)
        .mockResolvedValueOnce({ host: f.host, createdAt: 1000 })
        .mockResolvedValue({ host: { ...f.host, id: "other" }, createdAt: 1000 });
      break;
  }
  vi.mocked(prepareTrialTerminal).mockImplementation(async (_workspace, ops) => {
    await ops.beforeCreate!(f.account);
    return handle;
  });
  expect(await f.run("--recover-before-dispatch")).toBe(1);
  await expect(readFile(join(f.state, "terminal-create-intent.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(startTrialDispatch).not.toHaveBeenCalled();
  expect(acquireTrialWorktree).not.toHaveBeenCalled();
  expect(f.http).not.toHaveBeenCalled();
});

it("keeps an unconfirmed or nonexistent attempt out of both recovery entries", async () => {
  const f = await commandFixture();
  const write = vi.fn();
  for (const flag of ["--check-before-dispatch", "--recover-before-dispatch"]) {
    expect(await notionTrialRunCommand(["--project", projectName, flag], write)).toBe(1);
    expect(write).toHaveBeenLastCalledWith('{"status":"preflight-unavailable"}');
  }
  await expect(readFile(join(f.state, "trial.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(readNotionTrialReadiness).not.toHaveBeenCalled();
  expect(prepareTrialTerminal).not.toHaveBeenCalled();
});

it("rechecks a positively pre-create failure and runs the first worker on the same original attempt", async () => {
  const f = await commandFixture();
  vi.mocked(readNotionTrialReadiness).mockResolvedValue(ready);
  vi.mocked(acquireTrialWorktree).mockResolvedValue(f.host);
  vi.mocked(prepareTrialTerminal)
    .mockRejectedValueOnce(
      new TrialTerminalError("terminal-inventory", "Synthetic list unavailable."),
    )
    .mockImplementationOnce(async (_workspace, options) => {
      await options.beforeCreate!(f.account);
      await options.onCreated!(handle, incarnationId);
      return handle;
    });
  vi.mocked(startTrialDispatch).mockImplementation(
    async (_state, _workspace, _handle, attempt) => ({
      dispatchKey: attempt.dispatchKey,
      runId: "fixture-run",
      taskId: "fixture-task",
      dispatchId: "fixture-dispatch",
    }),
  );
  vi.mocked(readTrialDispatch).mockImplementation(
    async (_dir, _workspace, _account, binding, receipt) => ({
      binding,
      receipt,
      evidence: f.evidence,
    }),
  );
  vi.mocked(publishNotionTrialResult).mockResolvedValue({
    status: "published",
    resultBlockId: ready.resultBlockId,
    patch: "acknowledged",
  });
  vi.mocked(releaseTrialWorktree).mockResolvedValue("removed");
  const write = vi.fn(),
    run = () => notionTrialRunCommand(["--project", projectName], write);
  expect(await run()).toBe(1);
  const { key } = JSON.parse(await readFile(f.pausedFile, "utf8"));
  await expect(readFile(join(f.state, "terminal-create-intent.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await run()).toBe(0);
  expect(await run()).toBe(0);
  expect(vi.mocked(acquireTrialWorktree).mock.calls.map((args) => args[2])).toEqual([key, key]);
  expect(startTrialDispatch).toHaveBeenCalledTimes(1);
  expect(publishNotionTrialResult).toHaveBeenCalledTimes(1);
});

const secondTrialArgs = ["--project", projectName, "--scope-tool", "--trial", "phone-02"];
async function secondTrialFixture() {
  const f = await interruptedAttempt(true, ".p2-");
  const root = join(f.state, "..");
  const second = join(root, "scope-trials", "phone-02");
  const newState = join(second, "run"),
    newStore = join(newState, "trial.sqlite");
  const folder = join(dir!, "new-input");
  await mkdir(second, { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  await writeFile(join(folder, "안내서.md"), f.workspace.guide, { mode: 0o400 });
  await writeFile(join(folder, "help.txt"), f.workspace.help, { mode: 0o400 });
  await chmod(folder, 0o500);
  const next = {
    ...binding,
    submissionId: id(71),
    pageId: id(72),
    confirmationNotBefore: "2026-12-02T01:00:00Z",
    answerConfirmation: "direct-comment",
  };
  const bind = join(second, "pilot-scope-binding.json"),
    source = join(second, "pilot-scope-workspace.json");
  await writeFile(bind, JSON.stringify(next), { mode: 0o600 });
  await writeFile(source, JSON.stringify(folder), { mode: 0o600 });
  const oldIntent = join(f.state, "orca-dispatch-intent.json");
  await writeFile(
    oldIntent,
    JSON.stringify({
      key: f.key,
      run: "run_original",
      terminal: "term_original",
      hostId: f.hostId,
      workspace: f.fixture,
    }),
    { mode: 0o600 },
  );
  const previous = [
    join(root, ".env"),
    join(root, "pilot-scope-binding.json"),
    join(root, "pilot-scope-workspace.json"),
    join(f.fixture, "안내서.md"),
    join(f.fixture, "help.txt"),
    f.store,
    oldIntent,
  ];
  const originalData = () => Promise.all(previous.map((path) => readFile(path)));
  const run = () => f.run("--trial", "phone-02");
  const watch = (...flags: string[]) =>
    notionTrialWatchCommand([...secondTrialArgs, ...flags], new AbortController().signal, f.write);
  return {
    ...f,
    root,
    second,
    folder,
    newState,
    newStore,
    next,
    bind,
    source,
    originalData,
    run,
    watch,
  };
}
it("watches only the new submission and persists one independently confirmed scoped attempt across restarts", async () => {
  const f = await secondTrialFixture();
  const original = await f.originalData();
  const confirmation = {
    ...f.current,
    confirmationCommentId: id(73),
    questionBlockId: id(74),
    resultBlockId: id(75),
  };
  let approved = false;
  vi.mocked(readNotionTrialReadiness).mockImplementation(async (config, pin) => {
    expect(config.token).toBe("fixture-only-token");
    expect(pin).toEqual(f.next);
    return approved ? confirmation : { status: "held", reason: "confirmation-required" };
  });
  try {
    expect(await f.watch()).toBe(1);
    expect(f.write).toHaveBeenLastCalledWith('{"status":"held","reason":"confirmation-required"}');
    await expect(readFile(f.newStore)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(f.second, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
    await f.run();
    expect(startTrialDispatch).not.toHaveBeenCalled();
    const sqlite = await import("node:sqlite");
    function readState() {
      const db = openWorkflowDatabase(sqlite, f.newStore, { readOnly: true });
      try {
        return db
          .prepare("SELECT attempt,snapshot,readiness,receipt FROM notion_trial WHERE trial=1")
          .get()!;
      } finally {
        db.close();
      }
    }
    const initial = readState(),
      newAttempt = JSON.parse(String(initial.attempt));
    expect(newAttempt.dispatchKey).not.toBe(f.key);
    expect(initial.readiness).toBeNull();
    expect(JSON.parse(String(initial.snapshot))).toMatchObject({
      binding: f.next,
      scopeTool: true,
      workspace: { id: f.folder },
    });
    approved = true;
    expect(await f.watch("--watch")).toBe(0);
    expect(f.write).toHaveBeenLastCalledWith('{"status":"ready"}');
    vi.mocked(acquireTrialWorktree).mockResolvedValue(f.host);
    vi.mocked(prepareTrialTerminal).mockImplementation(async (ws, options) => {
      expect(ws).toBe(f.folder);
      expect(options.scope).toEqual({ directory: f.newState, dispatchKey: newAttempt.dispatchKey });
      await options.beforeCreate!(f.account);
      await options.onCreated!("term_second", "instance-second");
      await options.onVerifiedProfile!({
        providerAccount: "a".repeat(64),
        effectivePermissions: "b".repeat(64),
      });
      return "term_second";
    });
    const receipt = {
      dispatchKey: newAttempt.dispatchKey,
      runId: "run_second",
      taskId: "task_second",
      dispatchId: "ctx_second",
    };
    vi.mocked(startTrialDispatch).mockResolvedValue(receipt);
    await f.run();
    await f.run();
    expect(startTrialDispatch).toHaveBeenCalledExactlyOnceWith(
      f.newState,
      f.folder,
      "term_second",
      newAttempt,
      f.next.instruction,
      f.hostId,
      true,
    );
    const saved = readState();
    expect(saved.attempt).toBe(initial.attempt);
    expect(JSON.parse(String(saved.readiness))).toEqual(confirmation);
    expect(JSON.parse(String(saved.receipt))).toEqual(receipt);
    await writeFile(f.bind, JSON.stringify({ ...f.next, pageId: id(90) }));
    expect(await f.run()).toBe(1);
    expect(f.write).toHaveBeenLastCalledWith('{"status":"held","reason":"binding-mismatch"}');
    expect(readState()).toEqual(saved);
    expect(startTrialDispatch).toHaveBeenCalledOnce();
    expect(lookupTrialDispatch).not.toHaveBeenCalled();
    expect(publishNotionTrialResult).not.toHaveBeenCalled();
    expect(closeTrialTerminal).not.toHaveBeenCalled();
    expect(await f.originalData()).toEqual(original);
    vi.mocked(readNotionTrialReadiness).mockImplementationOnce(async (_config, selected) => {
      expect(selected).toEqual(binding);
      return f.current;
    });
    expect(
      await notionTrialWatchCommand(
        ["--project", projectName, "--scope-tool"],
        new AbortController().signal,
        f.write,
      ),
    ).toBe(0);
    expect(f.http).not.toHaveBeenCalled();
    for (const value of [
      f.key,
      newAttempt.dispatchKey,
      f.folder,
      f.next.submissionId,
      f.next.pageId,
      "fixture-only-token",
    ])
      expect(f.write.mock.calls.flat().join("\n")).not.toContain(value);
  } finally {
    await chmod(f.folder, 0o700);
  }
});
it.each([
  "submission",
  "page",
  "crossed-pages",
  "reused-folder",
  "linked-input",
  "linked-state",
  "linked-selection",
  "missing-binding",
] as const)(
  "stops a separate trial with %s before assignment and preserves original records",
  async (situation) => {
    const f = await secondTrialFixture();
    const original = await f.originalData();
    try {
      if (situation === "submission" || situation === "page" || situation === "crossed-pages") {
        const changed =
          situation === "page"
            ? { pageId: binding.pageId }
            : {
                submissionId: (situation === "crossed-pages"
                  ? binding.pageId
                  : binding.submissionId
                ).replaceAll("-", ""),
              };
        await writeFile(f.bind, JSON.stringify({ ...f.next, ...changed }));
      }
      if (situation === "reused-folder") await writeFile(f.source, JSON.stringify(f.fixture));
      if (situation === "linked-input") {
        const alias = join(f.second, "alias");
        await symlink(f.fixture, alias);
        await writeFile(f.source, JSON.stringify(alias));
      }
      if (situation === "linked-state") await symlink(f.state, f.newState);
      if (situation === "linked-selection") {
        await rm(f.second, { recursive: true });
        await symlink(await realpath(f.root), f.second);
      }
      if (situation === "missing-binding") await rm(f.bind);
      vi.mocked(readNotionTrialReadiness).mockClear();
      if (!["reused-folder", "linked-input", "linked-state"].includes(situation))
        expect(await f.watch()).toBe(1);
      expect(await f.run()).toBe(1);
      expect(vi.mocked(readNotionTrialReadiness)).not.toHaveBeenCalled();
      expect(acquireTrialWorktree).not.toHaveBeenCalled();
      expect(startTrialDispatch).not.toHaveBeenCalled();
      expect(lookupTrialDispatch).not.toHaveBeenCalled();
      expect(closeTrialTerminal).not.toHaveBeenCalled();
      expect(await f.originalData()).toEqual(original);
      expect(f.http).not.toHaveBeenCalled();
    } finally {
      await chmod(f.folder, 0o700);
    }
  },
);
it.each([
  ["--trial", "phone-02"],
  ["--scope-tool", "--trial"],
  ["--scope-tool", "--trial", "../phone-02"],
  ["--scope-tool", "--trial", "phone-03"],
  ["--scope-tool", "--trial", "phone-02", "--trial", "phone-02"],
])("refuses unsupported trial selectors on both commands (%s %s %s)", async (...flags) => {
  const argv = ["--project", projectName, ...flags],
    write = vi.fn();
  expect(await notionTrialRunCommand(argv, write)).toBe(2);
  expect(await notionTrialWatchCommand(argv, new AbortController().signal, write)).toBe(2);
  expect(readNotionTrialReadiness).not.toHaveBeenCalled();
  expect(startTrialDispatch).not.toHaveBeenCalled();
});
