import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import {
  lookupTrialDispatch,
  startTrialDispatch,
  trialWorkerSpec,
} from "../../src/pilot/notion-orca/trial-dispatch.js";
import {
  readOrcaReply,
  TrialDispatchError,
} from "../../src/pilot/notion-orca/trial-dispatch-outcome.js";

const runProcess = vi.hoisted(() =>
  vi.fn<
    (
      exe: string,
      args: string[],
      opts: { timeout: number },
      done: (err: Error | null, out: string, stderr: string) => void,
    ) => { stdin: PassThrough }
  >(),
);
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: runProcess,
}));

const attempt = {
  projectId: "fixture",
  workId: "work",
  sessionId: "session",
  taskId: "task",
  attemptId: "attempt",
  instructionVersion: 1,
  dispatchKey: "dsp_" + "ab".repeat(16),
};
const instruction = {
  goal: "Compare the two files",
  constraints: "Read only",
  completion: "Cite both lines",
};
const workspace = "/synthetic/fixture",
  hostId = "repo-fixture::/synthetic/child",
  terminal = "term_fixture";
const key = attempt.dispatchKey,
  incarnationId = "incarnation-fixture",
  run = "run_fixture",
  title = "ADDE " + key;
const uuid = "11111111-1111-4111-8111-111111111111";
const receipt = { dispatchKey: key, runId: run, taskId: "task_fixture", dispatchId: "ctx_fixture" };
const worker = {
  taskId: receipt.taskId,
  dispatchId: receipt.dispatchId,
  runId: run,
  terminal,
  workspace: hostId,
  state: "ready",
};
const task = { id: receipt.taskId, title, assignee: terminal, dispatchId: receipt.dispatchId };
const removed = {
  coverage: "complete",
  tasks: 0,
  dispatches: 0,
  terminals: 0,
  workers: 0,
  activeWorkersAtRemoval: 0,
  lastRemovedAt: null,
};
const request = { requestId: uuid, state: "absent" };
const owner = {
  consumer_generation: 1,
  coordinator_handle: "term_fixture-sender",
};
const originalRun = { run: { id: run, objective: title, legacy: 0, ...owner } };
const privateText = "sensitive-fixture-message";
const flags = ["--environment", "local", "--json"];
let dir: string;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

const save = (name: string, value: unknown) =>
  writeFile(join(dir, name), JSON.stringify(value), { mode: 0o600 });
function notSent(args: string[]) {
  throwReply(args, {
    requestSent: false,
    orchestrationRequestId: uuid,
    recovery: {
      orchestrationRequestId: uuid,
      disposition: "not_sent",
      recoveryBlocked: false,
      retryCommand: ["orca", ...args, ...flags, "--retry-request", uuid],
    },
  });
}
function throwReply(args: string[], data: unknown, code = "runtime_unavailable") {
  readOrcaReply(
    [...args, ...flags],
    JSON.stringify({ ok: false, error: { code, message: privateText, data } }),
    privateText,
    { code: 1 },
  );
  throw Error("Expected failure");
}
async function fixture() {
  dir = await mkdtemp(
    join(await realpath(new URL("../../node_modules/", import.meta.url)), ".adde-dispatch-start-"),
  );
  await save("prepared-terminal.json", { key, handle: terminal, incarnationId, hostId });
  const tasks = { runId: run, tasks: [] as (typeof task)[] };
  const workers = { scope: { source: "flag", run }, workers: [] as (typeof worker)[] };
  const views: Record<string, unknown> = {
    "run-create": originalRun,
    "task-list": tasks,
    "worker-list": workers,
    "request-show": request,
    "run-current": originalRun,
    "run-show": { runId: run, objective: title, removedWork: removed },
  };
  const startWorker = vi.fn<(args: string[], stdin: string | undefined) => unknown>(() => worker);
  const cli = vi.fn(async (args: string[], stdin?: string) => {
    if (args[0] !== "orchestration") throw Error("Unexpected command");
    if (args[1] === "worker-start") return startWorker(args, stdin);
    if (!args[1] || !(args[1] in views)) throw Error("Unexpected read");
    return views[args[1]];
  });
  const verify = vi.fn(async () => {});
  const first = () =>
    startTrialDispatch(dir, workspace, terminal, attempt, instruction, hostId, false, cli);
  const lookup = () =>
    lookupTrialDispatch(dir, workspace, attempt, cli, { instruction, scope: false, verify });
  const claimedRun = { key, terminal, workspace, hostId };
  async function savedRun(legacy = false) {
    if (!legacy) await save("orca-run-create-request.json", claimedRun);
    await save("orca-dispatch-intent.json", {
      ...claimedRun,
      run,
      ...(!legacy && {
        start: {
          version: 1,
          binding: attempt,
          owner,
          incarnationId,
          specDigest: createHash("sha256")
            .update(trialWorkerSpec(attempt, instruction))
            .digest("hex"),
          scope: false,
        },
      }),
    });
  }
  function listWorker() {
    tasks.tasks.push(task);
    workers.workers.push(worker);
  }
  return { tasks, workers, views, startWorker, cli, verify, first, lookup, savedRun, listWorker };
}
it("sends the exact spec over stdin once and restores a returned receipt from the original Run", async () => {
  const f = await fixture();
  expect(await f.first()).toEqual(receipt);
  const [[args, spec]] = f.startWorker.mock.calls as [[string[], string]];
  expect(args).toEqual([
    "orchestration",
    "worker-start",
    "--run",
    run,
    "--terminal",
    terminal,
    "--task-title",
    title,
    "--spec-file",
    "-",
    "--timeout-ms",
    "90000",
  ]);
  expect(spec).toBe(trialWorkerSpec(attempt, instruction));
  const planned = JSON.parse(await readFile(join(dir, "orca-dispatch-intent.json"), "utf8"));
  expect(planned.start.owner).toEqual(owner);
  expect(await stat(join(dir, "orca-worker-start-request.json"))).toMatchObject({ nlink: 1 });
  await expect(f.first()).rejects.toThrow();
  f.listWorker();
  expect(await f.lookup()).toEqual(receipt);
  expect(f.startWorker).toHaveBeenCalledTimes(1);
  expect(f.cli.mock.calls.filter(([a]) => a[1] === "run-create")).toHaveLength(1);
  expect(f.verify).not.toHaveBeenCalled();
});
it("retains the created Run but never issues the first worker request if its receipt has no owner", async () => {
  const f = await fixture();
  f.views["run-create"] = { run: { ...originalRun.run, coordinator_handle: null } };
  await expect(f.first()).rejects.toMatchObject({ phase: "run-create" });
  await expect(f.lookup()).rejects.toBeInstanceOf(TrialDispatchError);
  expect(JSON.parse(await readFile(join(dir, "orca-dispatch-intent.json"), "utf8")).run).toBe(run);
  await expect(stat(join(dir, "orca-worker-start-request.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.startWorker).not.toHaveBeenCalled();
});
it("keeps an original ownerless claim and an absent caller-scoped request under observation without reissuing it", async () => {
  const f = await fixture();
  await f.savedRun();
  const intentFile = "orca-dispatch-intent.json";
  const planned = JSON.parse(await readFile(join(dir, intentFile), "utf8"));
  delete planned.start.owner;
  await save(intentFile, planned);
  await save("orca-worker-start-request.json", planned);
  const observation = {
    outcome: "outcome-unknown",
    code: "agent_unconfigured",
    requestId: uuid,
    exitCode: 1,
  };
  await save("orca-worker-start-observation.json", { intent: planned, observation });
  for (let i = 0; i < 2; i++) {
    await expect(f.lookup()).rejects.toMatchObject({ observation });
    expect(f.cli.mock.calls.at(-1)?.[0]).toEqual([
      "orchestration",
      "request-show",
      "--request",
      uuid,
      "--full",
    ]);
  }
  expect(JSON.parse(await readFile(join(dir, intentFile), "utf8"))).toEqual(planned);
  await expect(stat(join(dir, "orca-worker-start-retry.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  f.listWorker();
  expect(await f.lookup()).toEqual(receipt);
  expect(f.startWorker).not.toHaveBeenCalled();
  expect(f.verify).not.toHaveBeenCalled();
});
it.each([
  ["bound target", `Terminal ${terminal} is not running a recognized agent.`, true],
  [
    "bound target and request",
    `Terminal ${terminal} is not running a recognized agent. Orchestration mutation request ID: ${uuid}.`,
    true,
  ],
  ["coordinator", `Terminal ${owner.coordinator_handle} is not running a recognized agent.`, false],
  [
    "different request",
    `Terminal ${terminal} is not running a recognized agent. Orchestration mutation request ID: 22222222-2222-4222-8222-222222222222.`,
    false,
  ],
  ["launcher error", "Agent launcher codex is disabled or unavailable.", false],
  ["unrecognized message", privateText, false],
] as const)(
  "records only the verified target check for %s and gives no replay on an absent receipt",
  async (_label, message, recognized) => {
    const f = await fixture();
    f.startWorker.mockImplementationOnce((args) =>
      readOrcaReply(
        [...args, ...flags],
        JSON.stringify({
          ok: false,
          error: { code: "agent_unconfigured", message, data: { orchestrationRequestId: uuid } },
        }),
        privateText,
        { code: 1 },
      ),
    );
    const expected = {
      outcome: "outcome-unknown",
      code: "agent_unconfigured",
      requestId: uuid,
      exitCode: 1,
      ...(recognized && { detail: "target-agent-unrecognized" }),
    };
    await expect(f.first()).rejects.toMatchObject({ observation: expected });
    const saved = JSON.parse(
      await readFile(join(dir, "orca-worker-start-observation.json"), "utf8"),
    );
    expect(saved.observation).toEqual(expected);
    await expect(f.lookup()).rejects.toMatchObject({ observation: expected });
    expect(f.startWorker).toHaveBeenCalledTimes(1);
  },
);
it.each([false, true])(
  "issues a never-reserved first start after concurrent rechecks, historical null routing fields: %s",
  async (historical) => {
    const f = await fixture();
    await f.savedRun();
    if (historical) {
      const name = "orca-dispatch-intent.json";
      const record = JSON.parse(await readFile(join(dir, name), "utf8"));
      Object.assign(record.start.owner, {
        coordinator_pane_key: null,
        coordinator_orca_session_id: null,
        coordinator_orca_session_id_generation: null,
      });
      await save(name, record);
    }
    expect(await lookupTrialDispatch(dir, workspace, attempt, f.cli)).toBeUndefined();
    const results = await Promise.allSettled([f.lookup(), f.lookup()]);
    expect(
      results.some((r) => r.status === "fulfilled" && r.value?.dispatchId === receipt.dispatchId),
    ).toBe(true);
    expect(f.startWorker).toHaveBeenCalledTimes(1);
    expect(f.verify).toHaveBeenCalledWith({ terminal, hostId, incarnationId });
    expect(f.cli.mock.calls.every(([a]) => a[1] !== "run-create")).toBe(true);
  },
);
it("uses only the original provider retry key after an explicit unsent reply, even across concurrent rechecks", async () => {
  const f = await fixture();
  f.startWorker.mockImplementationOnce(notSent);
  await expect(f.first()).rejects.toMatchObject({
    observation: {
      outcome: "not-sent",
      code: "runtime_unavailable",
      requestId: uuid,
      retryWithSameRequest: true,
    },
  });
  const filename = join(dir, "orca-worker-start-observation.json");
  const saved = await readFile(filename, "utf8");
  expect((await stat(filename)).mode & 0o777).toBe(0o600);
  expect(saved).not.toContain(privateText);
  expect(saved).not.toContain(instruction.goal);
  expect(saved).not.toContain("--retry-request");
  await Promise.allSettled([f.lookup(), f.lookup()]);
  expect(f.startWorker).toHaveBeenCalledTimes(2);
  const [first, second] = f.startWorker.mock.calls;
  expect(second).toEqual([[...first![0], "--retry-request", uuid], first![1]]);
  await expect(f.lookup()).rejects.toBeInstanceOf(TrialDispatchError);
  f.listWorker();
  f.views["request-show"] = {
    requestId: uuid,
    state: "completed",
    method: "orchestration.workerStart",
    receipt: worker,
  };
  expect(await f.lookup()).toEqual(receipt);
  expect(f.startWorker).toHaveBeenCalledTimes(2);
});
it.each([
  { ...request, requestId: "22222222-2222-4222-8222-222222222222" },
  { ...request, method: "orchestration.workerStart" },
  { ...request, state: "completed", method: "orchestration.send", receipt: worker },
] as const)(
  "refuses a lookup for a different request, method or contradictory absent receipt",
  async (different) => {
    const f = await fixture();
    f.startWorker.mockImplementationOnce((args) =>
      throwReply(args, { orchestrationRequestId: uuid }, "agent_unconfigured"),
    );
    await expect(f.first()).rejects.toBeInstanceOf(TrialDispatchError);
    f.listWorker();
    f.views["request-show"] = different;
    await expect(f.lookup()).rejects.toBeInstanceOf(TrialDispatchError);
    expect(f.startWorker).toHaveBeenCalledTimes(1);
  },
);
it("keeps the original request key when the retry loses its reply, without issuing a third start", async () => {
  const f = await fixture();
  f.startWorker.mockImplementationOnce(notSent).mockImplementationOnce(() => {
    throw Error(privateText);
  });
  await expect(f.first()).rejects.toThrow();
  await expect(f.lookup()).rejects.toMatchObject({ observation: { outcome: "outcome-unknown" } });
  f.views["request-show"] = {
    requestId: uuid,
    state: "pending",
    method: "orchestration.workerStart",
  };
  await expect(f.lookup()).rejects.toMatchObject({
    observation: { outcome: "outcome-unknown", requestId: uuid },
  });
  expect(f.cli.mock.calls.at(-1)?.[0]).toEqual([
    "orchestration",
    "request-show",
    "--request",
    uuid,
    "--full",
  ]);
  f.listWorker();
  f.views["request-show"] = {
    requestId: uuid,
    state: "completed",
    method: "orchestration.workerStart",
    receipt: { ...worker, terminal: "term_other" },
  };
  await expect(f.lookup()).rejects.toThrow();
  f.views["request-show"] = {
    requestId: uuid,
    state: "completed",
    method: "orchestration.workerStart",
    receipt: worker,
  };
  expect(await f.lookup()).toEqual(receipt);
  expect(f.startWorker).toHaveBeenCalledTimes(2);
});
it.each([
  "legacy",
  "lost-reply",
  "refused",
  "partial",
  "inventory-warning",
  "unissued-worker",
  "wrong-sender-run",
  "changed-coordinator",
  "historical-pane",
  "new-consumer",
  "removed-work",
  "changed-confirmation",
  "changed-spec",
  "changed-attempt",
  "worker-appeared",
] as const)("holds %s without sending a worker request on recovery", async (situation) => {
  const f = await fixture();
  if (situation === "legacy") await f.savedRun(true);
  else if (situation === "lost-reply" || situation === "refused") {
    f.startWorker.mockImplementationOnce((args) =>
      throwReply(
        args,
        situation === "refused"
          ? { effectsApplied: false }
          : {
              orchestrationRequestId: uuid,
              recovery: { orchestrationRequestId: uuid, disposition: "outcome_unknown" },
            },
      ),
    );
    await expect(f.first()).rejects.toMatchObject({
      observation: {
        outcome: situation === "refused" ? "rejected-without-effects" : "outcome-unknown",
      },
    });
  } else await f.savedRun();
  const issued = f.startWorker.mock.calls.length;
  if (situation === "partial") f.views["worker-list"] = { ...f.workers, nextCursor: "next" };
  if (situation === "inventory-warning")
    f.views["worker-list"] = { ...f.workers, warnings: [privateText] };
  if (situation === "unissued-worker") f.listWorker();
  if (situation === "wrong-sender-run")
    f.views["run-current"] = { run: { ...originalRun.run, id: "run_other" } };
  if (situation === "changed-coordinator")
    f.views["run-current"] = { run: { ...originalRun.run, coordinator_handle: "term_other" } };
  if (situation === "historical-pane") {
    const name = "orca-dispatch-intent.json";
    const original = JSON.parse(await readFile(join(dir, name), "utf8"));
    original.start.owner.coordinator_pane_key = "fixture-original-pane";
    await save(name, original);
  }
  if (situation === "new-consumer")
    f.views["run-current"] = { run: { ...originalRun.run, consumer_generation: 2 } };
  if (situation === "removed-work")
    f.views["run-show"] = {
      runId: run,
      objective: title,
      removedWork: { ...removed, dispatches: 1 },
    };
  if (situation === "changed-confirmation")
    f.verify.mockRejectedValue(Error("Confirmation changed"));
  if (situation === "worker-appeared")
    f.verify.mockImplementation(async () => {
      f.workers.workers.push({ ...worker, terminal: "term_other" });
    });
  const act =
    situation === "changed-attempt" || situation === "changed-spec"
      ? () =>
          lookupTrialDispatch(
            dir,
            workspace,
            situation === "changed-attempt" ? { ...attempt, attemptId: "different" } : attempt,
            f.cli,
            { instruction: { ...instruction, goal: "Changed" }, scope: false, verify: f.verify },
          )
      : f.lookup;
  for (let i = 0; i < 2; i++) expect(await act().catch(() => undefined)).toBeUndefined();
  expect(f.startWorker).toHaveBeenCalledTimes(issued);
  if (situation === "legacy" || situation === "lost-reply") {
    f.listWorker();
    expect(await f.lookup()).toEqual(receipt);
    expect(f.startWorker).toHaveBeenCalledTimes(issued);
  }
});
it.each([
  "changed-command",
  "blocked",
  "wrong-key",
  "partial-error",
  "effects",
  "received",
  "stderr-only",
  "killed",
  "reserved-code",
] as const)(
  "never authorizes a new request on %s, keeps diagnostic output bounded",
  async (ambiguity) => {
    const f = await fixture();
    f.startWorker.mockImplementationOnce((args) => {
      const recovery = {
        orchestrationRequestId: uuid,
        disposition: "not_sent",
        recoveryBlocked: false,
        retryCommand: ["orca", ...args, ...flags, "--retry-request", uuid],
      };
      if (ambiguity === "changed-command") recovery.retryCommand[2] = "run-create";
      if (ambiguity === "blocked") recovery.recoveryBlocked = true;
      if (ambiguity === "wrong-key")
        recovery.orchestrationRequestId = "22222222-2222-4222-8222-222222222222";
      const data = {
        requestSent: false,
        orchestrationRequestId: uuid,
        recovery,
        ...(ambiguity === "effects" && { residualResources: [privateText] }),
      };
      const e = {
        code: ambiguity === "reserved-code" ? "spawn-failed" : "runtime_timeout",
        message: privateText,
        data:
          ambiguity === "partial-error"
            ? null
            : ambiguity === "reserved-code"
              ? { requestSent: false }
              : data,
      };
      return readOrcaReply(
        [...args, ...flags],
        ambiguity === "stderr-only"
          ? ""
          : JSON.stringify({
              ok: false,
              error: e,
              ...(ambiguity === "received" && {
                result: { ...worker, state: "failed", lastError: privateText },
              }),
            }),
        "error: runtime_timeout: " + privateText,
        { code: 1, killed: ambiguity === "killed" },
      );
    });
    await expect(f.first()).rejects.toBeInstanceOf(TrialDispatchError);
    expect(await f.lookup().catch(() => undefined)).toBeUndefined();
    expect(f.startWorker).toHaveBeenCalledTimes(1);
    expect(await readFile(join(dir, "orca-worker-start-observation.json"), "utf8")).not.toContain(
      privateText,
    );
  },
);
it("only a native failure to spawn the executable permits one unkeyed retry after an issued claim", async () => {
  const f = await fixture();
  f.startWorker.mockImplementationOnce(() =>
    readOrcaReply([], "", "", { syscall: "spawn orca", code: "ENOENT" }),
  );
  await expect(f.first()).rejects.toMatchObject({
    observation: { outcome: "not-sent", code: "spawn-failed" },
  });
  expect(await f.lookup()).toEqual(receipt);
  expect(f.startWorker.mock.calls[1]).toEqual(f.startWorker.mock.calls[0]);
  await expect(f.lookup()).rejects.toThrow();
  expect(f.startWorker).toHaveBeenCalledTimes(2);
});
it("waits through the installed CLI's 90s readiness, 50s transport grace and receipt lookup on its normal subprocess path", async () => {
  await fixture();
  vi.useFakeTimers();
  try {
    let notify = () => {};
    const issued = new Promise<void>((done) => {
      notify = done;
    });
    runProcess.mockImplementation((_exe, args, options, done) => {
      const stdin = new PassThrough();
      if (args[1] === "run-create") {
        expect(options.timeout).toBe(110_000);
        done(null, JSON.stringify({ ok: true, result: originalRun }), "");
      } else {
        const readinessMs = Number(args[args.indexOf("--timeout-ms") + 1]);
        const rpcTimeoutMs = readinessMs + 50_000;
        expect(rpcTimeoutMs).toBe(140_000);
        expect(options.timeout).toBe(rpcTimeoutMs + 5_000 + 5_000 + 110_000);
        const official = {
          ok: false,
          error: {
            code: "runtime_timeout",
            data: {
              orchestrationRequestId: uuid,
              recovery: { orchestrationRequestId: uuid, disposition: "outcome_unknown" },
            },
          },
        };
        const reply = setTimeout(
          () => done(Object.assign(Error("exit"), { code: 1 }), JSON.stringify(official), ""),
          rpcTimeoutMs + 5_000,
        );
        if (options.timeout)
          setTimeout(() => {
            clearTimeout(reply);
            done(Object.assign(Error("early kill"), { killed: true }), "", "");
          }, options.timeout);
        notify();
      }
      return { stdin };
    });
    const pending = startTrialDispatch(
      dir,
      workspace,
      terminal,
      attempt,
      instruction,
      hostId,
    ).catch((e) => e);
    await issued;
    await vi.advanceTimersByTimeAsync(145_000);
    expect(await pending).toMatchObject({
      observation: { outcome: "outcome-unknown", code: "runtime_timeout", requestId: uuid },
    });
    expect(
      JSON.parse(await readFile(join(dir, "orca-worker-start-observation.json"), "utf8"))
        .observation.requestId,
    ).toBe(uuid);
  } finally {
    vi.useRealTimers();
    runProcess.mockReset();
  }
});
