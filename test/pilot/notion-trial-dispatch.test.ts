import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import {
  completedTrialEvidence,
  completedTrialTurn,
  isTrialTranscriptPath,
  lookupTrialDispatch,
  matchesTrialHost,
  readTrialDispatch,
  readTrialFollowUpReport,
  readTrialReservedAnswer,
  trialWorkerSpec,
} from "../../src/pilot/notion-orca/trial-dispatch.js";
import {
  TrialWorkerConflict,
  trialScopeQuestion,
  trialScopeAnswer,
  type TrialDeliveredAnswer,
} from "../../src/pilot/notion-orca/orca.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { answerRollout } from "./fixtures/answer-rollout.js";

const key = "dispatch-test",
  thread = "thread-1",
  workspace = "/fixture";
const binding = {
  projectId: "p",
  workId: "w",
  sessionId: "s",
  taskId: "t",
  attemptId: "a",
  instructionVersion: 1,
  dispatchKey: key,
};
const instruction = {
  goal: "Compare both commands",
  constraints: "Read only",
  completion: "Cite both lines",
};
const evidence = {
  guide: { line: 4, command: "demo show" },
  help: { line: 2, command: "demo list" },
};
const answer = JSON.stringify({ key, ...evidence });
function rows() {
  return [
    { type: "session_meta", payload: { id: thread, cwd: workspace } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ text: trialWorkerSpec(binding, instruction) }],
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ text: answer }],
      },
    },
    {
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: answer },
    },
  ];
}
function serialize(input: unknown[]) {
  return input.map((i) => JSON.stringify(i)).join("\n") + "\n";
}
describe("completed provider report bound to the supervised trial", () => {
  it("asks the selected worker to use the returned scope without giving it the answer", () => {
    const spec = trialWorkerSpec(binding, instruction, true);
    expect(spec).toContain("ask_trial_scope");
    expect(spec).toContain("exact answer returned by the tool");
    expect(spec).not.toContain(trialScopeAnswer);
  });
  it("accepts the matching completed assistant final for the pinned task", () => {
    expect(completedTrialEvidence(serialize(rows()), thread, workspace, key)).toEqual(evidence);
  });
  it("binds a scope question to the original completed turn and keeps it out of reports", () => {
    const question = "영문 예시도 검토할까요?";
    const final = JSON.stringify({ kind: "question", key, question });
    const log = serialize(rows()).replaceAll(JSON.stringify(answer), JSON.stringify(final));
    expect(completedTrialTurn(log, thread, workspace, key)).toEqual({
      kind: "question",
      question,
      threadId: thread,
      turnId: "turn-1",
    });
    expect(completedTrialEvidence(log, thread, workspace, key)).toBeUndefined();
    expect(completedTrialTurn(log, "other", workspace, key)).toBeUndefined();
    expect(completedTrialTurn(log.trimEnd(), thread, workspace, key)).toBeUndefined();
    for (const invalid of [
      { kind: "question", key, question, ...evidence },
      { kind: "question", key, question: "Other?" },
    ]) {
      const invalidLog = log.replaceAll(
        JSON.stringify(final),
        JSON.stringify(JSON.stringify(invalid)),
      );
      expect(() => completedTrialTurn(invalidLog, thread, workspace, key)).toThrow();
    }
  });
  it.each([
    "wrong-thread",
    "wrong-directory",
    "wrong-key",
    "draft",
    "no-final",
    "no-completion",
    "different-turn",
    "mismatching-final",
  ])("rejects %s", (reason) => {
    const r = rows();
    if (reason === "draft") r[3]!.payload.phase = "commentary";
    if (reason === "no-final") r.splice(3, 1);
    if (reason === "no-completion") r.pop();
    if (reason === "different-turn") r[4]!.payload.turn_id = "another";
    if (reason === "mismatching-final") r[4]!.payload.last_agent_message = "other";
    expect(
      completedTrialEvidence(
        serialize(r),
        reason === "wrong-thread" ? "other" : thread,
        reason === "wrong-directory" ? "/other" : workspace,
        reason === "wrong-key" ? "other" : key,
      ),
    ).toBeUndefined();
  });
  it("rejects two reports, ignores a partially written final journal line", () => {
    expect(() =>
      completedTrialEvidence(serialize([...rows(), ...rows().slice(1)]), thread, workspace, key),
    ).toThrow();
    expect(
      completedTrialEvidence(serialize(rows()).trimEnd(), thread, workspace, key),
    ).toBeUndefined();
  });
  it("rejects two assistant finals in the same completed assignment turn", () => {
    const events = rows();
    events.splice(3, 0, events[3]!);
    expect(() => completedTrialTurn(serialize(events), thread, workspace, key)).toThrow();
  });
  it("holds a completed question if another completed assignment turn has an uncorroborated final", () => {
    const question = JSON.stringify({ kind: "question", key, question: "영문 예시도 검토할까요?" });
    const first = serialize(rows()).replaceAll(JSON.stringify(answer), JSON.stringify(question));
    const second = rows().slice(1);
    second.at(-1)!.payload.last_agent_message = "different";
    expect(() => completedTrialTurn(first + serialize(second), thread, workspace, key)).toThrow();
  });
  it("passes readOnly to the shared connection factory for the provider-owned database", async () => {
    const sqlite = await import("node:sqlite");
    const db = openWorkflowDatabase(sqlite, ":memory:", { readOnly: true });
    try {
      expect(() => db.exec("CREATE TABLE sample (v TEXT)")).toThrow(/readonly/i);
    } finally {
      db.close();
    }
  });
});

async function dispatchFixture() {
  const dir = await mkdtemp(
    join(
      await realpath(new URL("../../node_modules", import.meta.url)),
      ".trial-question-dispatch-",
    ),
  );
  const prepared = {
    key,
    hostId: "repo::/fixture-host",
    handle: "term_fixture",
    incarnationId: "original-incarnation",
  };
  const receipt = {
    dispatchKey: key,
    runId: "run_fixture",
    taskId: "task_fixture",
    dispatchId: "ctx_fixture",
  };
  const planned = {
    key,
    hostId: prepared.hostId,
    run: receipt.runId,
    terminal: prepared.handle,
    workspace,
  };
  const worker = {
    ...receipt,
    terminal: prepared.handle,
    workspace: prepared.hostId,
    state: "ready",
  };
  const terminal = {
    executionHostId: "local",
    worktreeId: prepared.hostId,
    handle: prepared.handle,
    incarnationId: prepared.incarnationId,
  };
  const question = trialScopeQuestion;
  const final = JSON.stringify({ kind: "question", key, question });
  const original = serialize(rows()).replaceAll(JSON.stringify(answer), JSON.stringify(final));
  try {
    const sessions = join(dir, "sessions");
    await mkdir(sessions, { mode: 0o700 });
    const path = join(sessions, "synthetic.jsonl");
    await writeFile(path, original, { mode: 0o600 });
    const db = openWorkflowDatabase(await import("node:sqlite"), join(dir, "state_5.sqlite"));
    try {
      db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT)");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(thread, path, workspace);
    } finally {
      db.close();
    }
    await writeFile(join(dir, "orca-dispatch-intent.json"), JSON.stringify(planned), {
      mode: 0o600,
    });
    const saved = (record: typeof prepared) =>
      writeFile(join(dir, "prepared-terminal.json"), JSON.stringify(record), { mode: 0o600 });
    await saved(prepared);
    const inspector = (live = terminal, current = worker) =>
      vi.fn(async (args: string[]) => {
        if (args.join(" ") === "orchestration worker-show --dispatch ctx_fixture") return current;
        if (args.join(" ") === "terminal show --terminal term_fixture") return { terminal: live };
        throw Error("Unexpected command");
      });
    const read = (live = terminal, current = worker, delivery?: TrialDeliveredAnswer) => {
      const inspect = inspector(live, current);
      return delivery
        ? readTrialFollowUpReport(dir, workspace, dir, delivery, inspect)
        : readTrialDispatch(dir, workspace, dir, binding, receipt, inspect);
    };
    const delivery: TrialDeliveredAnswer = {
      worker: {
        kind: "question",
        question,
        binding,
        receipt,
        threadId: thread,
        turnId: "turn-1",
        hostId: prepared.hostId,
        terminal: prepared.handle,
        incarnationId: prepared.incarnationId,
      },
      nextTurn: {
        parentTurnId: "turn-1",
        turnId: "turn-answer",
        role: "user",
        input: {
          deliveryId: "00000000-0000-4000-8000-000000000020",
          questionKey: key + "/scope",
          version: 1,
          text: trialScopeAnswer,
        },
      },
    };
    return { dir, path, original, prepared, terminal, worker, delivery, inspector, read, saved };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

it("recovers only one matching worker from a complete listing, including an omitted final cursor", async () => {
  const { dir, worker, delivery } = await dispatchFixture();
  try {
    const { receipt } = delivery.worker;
    const tasks = { runId: receipt.runId, tasks: [{ id: receipt.taskId, title: "ADDE " + key }] };
    const scope = { source: "flag", run: receipt.runId };
    const recover = async (page: object) => {
      const inspect = vi.fn(async (args: string[]) => {
        if (args.join(" ") === "orchestration task-list --run " + receipt.runId) return tasks;
        if (args.join(" ") === "orchestration worker-list --run " + receipt.runId + " --limit 100")
          return page;
        throw Error("Unexpected recovery command");
      });
      return lookupTrialDispatch(dir, workspace, binding, inspect);
    };
    for (const last of [{}, { nextCursor: null }])
      expect(await recover({ scope, workers: [worker], ...last })).toEqual(receipt);
    for (const page of [
      { scope, workers: [worker], nextCursor: "more" },
      { scope: { ...scope, run: "run_other" }, workers: [worker] },
      { scope, workers: [{ ...worker, taskId: "task_other" }] },
      { scope, workers: [{ ...worker, runId: "run_other" }] },
      { scope, workers: [{ ...worker, terminal: "term_other" }] },
      { scope, workers: [{ ...worker, workspace: "other" }] },
      { scope, workers: [worker, { ...worker, dispatchId: "ctx_other" }] },
    ])
      expect(await recover(page)).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("binds a question to the controller's prepared terminal incarnation, worker receipt and unique completed thread", async () => {
  const { dir, path, original, prepared, terminal, worker, delivery, read, saved } =
    await dispatchFixture();
  const { receipt } = delivery.worker;
  try {
    expect(await read()).toEqual(delivery.worker);
    const input = (data: unknown) => ({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: JSON.stringify(data) }],
      },
    });
    const start = (turn_id: string) => ({
      type: "event_msg",
      payload: { type: "task_started", turn_id },
    });
    const report = {
      kind: "answer-report",
      key,
      deliveryId: delivery.nextTurn.input.deliveryId,
      scope: trialScopeAnswer,
      ...evidence,
    };
    const output = (data: unknown) => ({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: JSON.stringify(data) }],
      },
    });
    const done = (data: unknown, turn_id = delivery.nextTurn.turnId) => ({
      type: "event_msg",
      payload: { type: "task_complete", turn_id, last_agent_message: JSON.stringify(data) },
    });
    const started = start(delivery.nextTurn.turnId),
      user = input(delivery.nextTurn.input),
      assistant = output(report),
      complete = done(report);
    const followUp = () => read(terminal, worker, delivery);
    expect(await followUp()).toBeUndefined();
    await writeFile(path, original + serialize([started, user, assistant, complete]).trimEnd());
    expect(await followUp()).toBeUndefined();
    await writeFile(path, original + serialize([started, user, assistant, complete]));
    expect(await followUp()).toEqual({
      binding,
      receipt,
      evidence,
      followUp: { delivery, scope: trialScopeAnswer },
    });
    await expect(
      read({ ...terminal, incarnationId: "replacement" }, worker, delivery),
    ).rejects.toThrow();
    await expect(read(terminal, { ...worker, taskId: "task_other" }, delivery)).rejects.toThrow();
    await expect(
      read(terminal, worker, { ...delivery, worker: { ...delivery.worker, threadId: "other" } }),
    ).rejects.toThrow();
    for (const events of [
      [start("intervening"), started, user, assistant, complete],
      [user, started, user, assistant, complete],
      [
        { ...started, payload: { ...started.payload, parent_turn_id: "foreign" } },
        user,
        assistant,
        complete,
      ],
      [
        started,
        user,
        { type: "turn_context", payload: { turn_id: "foreign" } },
        assistant,
        complete,
      ],
      [
        started,
        user,
        { ...assistant, payload: { ...assistant.payload, turn_id: "foreign" } },
        complete,
      ],
      [started, assistant, complete],
      [started, user, user, assistant, complete],
      [started, user, assistant, assistant, complete],
      [started, input({ ...delivery.nextTurn.input, questionKey: "foreign" }), assistant, complete],
      [started, input({ ...delivery.nextTurn.input, deliveryId: "other" }), assistant, complete],
      [started, user, assistant, done({ ...report, key: "foreign" })],
      [started, user, assistant, done(report, "other")],
      [started, user, assistant, complete, started],
      [started, user, assistant, complete, complete],
      [
        started,
        user,
        output({ ...report, scope: "영문 예시도 검토" }),
        done({ ...report, scope: "영문 예시도 검토" }),
      ],
      [
        started,
        user,
        output({ ...report, deliveryId: "other" }),
        done({ ...report, deliveryId: "other" }),
      ],
      [
        started,
        user,
        output({ ...report, key: "other-dispatch" }),
        done({ ...report, key: "other-dispatch" }),
      ],
      [
        started,
        user,
        output({ ...report, guide: { ...report.guide, otherFile: "foreign" } }),
        done({ ...report, guide: { ...report.guide, otherFile: "foreign" } }),
      ],
      [
        started,
        user,
        { type: "event_msg", payload: { type: "turn_aborted", turn_id: delivery.nextTurn.turnId } },
      ],
      [
        started,
        user,
        assistant,
        complete,
        { type: "event_msg", payload: { type: "turn_aborted", turn_id: delivery.nextTurn.turnId } },
      ],
    ]) {
      await writeFile(path, original + serialize(events));
      await expect(followUp()).rejects.toThrow();
    }
    await writeFile(path, original);
    for (const change of [
      { incarnationId: "replacement" },
      { worktreeId: "other-host" },
      { handle: "term_other" },
      { executionHostId: "remote" },
    ])
      await expect(read({ ...terminal, ...change })).rejects.toThrow();
    await expect(read(terminal, { ...worker, taskId: "task_other" })).rejects.toThrow();
    for (const change of [{ key: "other" }, { hostId: "other-host" }, { handle: "term_other" }]) {
      await saved({ ...prepared, ...change });
      await expect(read()).rejects.toThrow();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("reading an existing answer reservation from the original worker's journal", () => {
  function paginatedJournal(journal: string) {
    return serialize(
      journal
        .trimEnd()
        .split("\n")
        .map((line, ordinal) => {
          const event = JSON.parse(line);
          if (event.type === "session_meta") event.payload.history_mode = "paginated";
          return { ...event, ordinal };
        }),
    );
  }
  const histories: [
    string,
    (r: ReturnType<typeof answerRollout>) => unknown[],
    "observed" | "pending" | "conflict",
    "paginated"?,
  ][] = [
    ["legacy input before completion", (r) => [r.start, r.raw, r.legacy], "observed"],
    [
      "paginated user item before the raw record",
      (r) => [r.start, r.paginated, r.raw],
      "observed",
      "paginated",
    ],
    [
      "native event from a different history mode",
      (r) => [r.start, r.raw, r.legacy],
      "conflict",
      "paginated",
    ],
    [
      "a completed item with missing attribution",
      (r) => [
        r.start,
        r.raw,
        r.paginated,
        { type: "event_msg", payload: { type: "item_completed" } },
      ],
      "conflict",
      "paginated",
    ],
    [
      "completed answer followed by another ordinary turn",
      (r) => [
        r.start,
        r.legacy,
        r.raw,
        r.final,
        r.complete,
        { ...r.start, payload: { ...r.start.payload, turn_id: "later" } },
        { ...r.legacy, payload: { ...r.legacy.payload, message: "Another input" } },
      ],
      "observed",
    ],
    ["waiting at the original question", () => [], "pending"],
    ["user-role history insertion alone", (r) => [r.start, r.raw], "pending"],
    [
      "a final report cannot establish native input by itself",
      (r) => [r.start, r.raw, r.final, r.complete],
      "pending",
    ],
    ["only the client-facing event", (r) => [r.start, r.legacy], "pending"],
    ["only a final report after the question", (r) => [r.start, r.final, r.complete], "conflict"],
    [
      "a different user message in the same turn",
      (r) => [
        r.start,
        r.raw,
        { ...r.legacy, payload: { ...r.legacy.payload, message: "different" } },
      ],
      "conflict",
    ],
    [
      "attached input alongside the answer",
      (r) => [
        r.start,
        r.raw,
        { ...r.legacy, payload: { ...r.legacy.payload, images: ["synthetic-image"] } },
      ],
      "conflict",
    ],
    [
      "a different turn's native user item",
      (r) => [
        r.start,
        r.raw,
        { ...r.paginated, payload: { ...r.paginated.payload, turn_id: "another" } },
      ],
      "conflict",
      "paginated",
    ],
    [
      "a different thread's native user item",
      (r) => [
        r.start,
        r.raw,
        { ...r.paginated, payload: { ...r.paginated.payload, thread_id: "another" } },
      ],
      "conflict",
      "paginated",
    ],
    ["two native messages in one turn", (r) => [r.start, r.raw, r.legacy, r.legacy], "conflict"],
    [
      "a later turn repeats the delivery",
      (r) => [
        r.start,
        r.raw,
        r.legacy,
        r.final,
        r.complete,
        { ...r.start, payload: { ...r.start.payload, turn_id: "later" } },
        r.legacy,
      ],
      "conflict",
    ],
    [
      "the immediate successor belonged to another input",
      (r) => [
        { ...r.start, payload: { ...r.start.payload, turn_id: "intervening" } },
        { ...r.legacy, payload: { ...r.legacy.payload, message: "intervening" } },
        r.start,
        r.raw,
        r.legacy,
      ],
      "conflict",
    ],
    [
      "worker activity before the input",
      (r) => [
        r.start,
        { type: "response_item", payload: { type: "function_call" } },
        r.raw,
        r.legacy,
      ],
      "conflict",
    ],
    [
      "sibling history after the scoped final",
      (r) => [
        r.start,
        r.raw,
        r.legacy,
        r.final,
        r.complete,
        {
          ...r.start,
          payload: { ...r.start.payload, turn_id: "sibling", parent_turn_id: "turn-1" },
        },
      ],
      "conflict",
    ],
    [
      "attribution points to an unrelated turn",
      (r) => [
        {
          ...r.start,
          payload: {
            ...r.start.payload,
            turn_attribution: { turn_id: r.start.payload.turn_id, parent_turn_id: "unrelated" },
          },
        },
        r.raw,
        r.legacy,
      ],
      "conflict",
    ],
    [
      "rollback after apparent delivery",
      (r) => [
        r.start,
        r.raw,
        r.legacy,
        r.final,
        r.complete,
        { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
      ],
      "conflict",
    ],
    [
      "compaction in the history",
      (r) => [
        r.start,
        r.raw,
        r.legacy,
        { type: "compacted", payload: { message: "synthetic compaction" } },
      ],
      "conflict",
    ],
  ];
  it.each(histories)("%s", async (_name, events, expected, mode) => {
    const f = await dispatchFixture();
    try {
      const inspect = f.inspector();
      const journal = f.original + serialize(events(answerRollout(f.delivery, evidence)));
      await writeFile(f.path, mode === "paginated" ? paginatedJournal(journal) : journal);
      const result = readTrialReservedAnswer(
        f.dir,
        workspace,
        f.dir,
        f.delivery.worker,
        f.delivery.nextTurn.input,
        inspect,
      );
      if (expected === "conflict") await expect(result).rejects.toThrow(TrialWorkerConflict);
      else expect(await result).toEqual(expected === "observed" ? f.delivery : undefined);
      expect(inspect.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
        ["orchestration", "worker-show"],
        ["terminal", "show"],
      ]);
    } finally {
      await rm(f.dir, { recursive: true, force: true });
    }
  });
  it("holds forks and incomplete or changing snapshots even after finding both input records", async () => {
    const f = await dispatchFixture();
    try {
      const { worker, nextTurn } = f.delivery;
      const { start, raw, paginated } = answerRollout(f.delivery, evidence);
      const clean = paginatedJournal(f.original + serialize([start, raw, paginated]));
      const read = (inspect: (args: string[]) => Promise<unknown> = f.inspector()) =>
        readTrialReservedAnswer(f.dir, workspace, f.dir, worker, nextTurn.input, inspect);
      for (const ancestry of [
        { session_id: "different-root" },
        { forked_from_id: "fork" },
        { parent_thread_id: "parent" },
        { history_base: { thread_id: "other", ordinal: 2 } },
        { attached_thread: true },
        { forked_from_ordinal_exclusive: 0 },
        { subagent_history_start_ordinal: 1 },
      ]) {
        const lines = clean.trimEnd().split("\n");
        const meta = JSON.parse(lines[0]!);
        lines[0] = JSON.stringify({ ...meta, payload: { ...meta.payload, ...ancestry } });
        await writeFile(f.path, lines.join("\n") + "\n");
        await expect(read()).rejects.toThrow(TrialWorkerConflict);
      }
      for (const ordinal of [undefined, 0, 991]) {
        const lines = clean.trimEnd().split("\n");
        lines[3] = JSON.stringify({ ...JSON.parse(lines[3]!), ordinal });
        await writeFile(f.path, lines.join("\n") + "\n");
        await expect(read()).rejects.toThrow(TrialWorkerConflict);
      }
      await writeFile(f.path, clean + '{"type":');
      expect(await read()).toBeUndefined();
      await writeFile(f.path, clean);
      const original = f.inspector();
      expect(
        await read(async (args) => {
          if (args[0] === "terminal") await appendFile(f.path, '{"type":');
          return original(args);
        }),
      ).toBeUndefined();
      await writeFile(f.path, clean);
      expect(
        await read(async (args) => {
          if (args[0] === "terminal") {
            const db = openWorkflowDatabase(
              await import("node:sqlite"),
              join(f.dir, "state_5.sqlite"),
            );
            try {
              db.prepare("UPDATE threads SET id=?").run("replacement-thread");
            } finally {
              db.close();
            }
          }
          return original(args);
        }),
      ).toBeUndefined();
    } finally {
      await rm(f.dir, { recursive: true, force: true });
    }
  });
  it("requires the pinned receipt, instance, thread, question and answer even for a complete native record", async () => {
    const f = await dispatchFixture();
    try {
      const {
        worker,
        nextTurn: { input },
      } = f.delivery;
      const r = answerRollout(f.delivery, evidence);
      await writeFile(
        f.path,
        f.original + serialize([r.start, r.raw, r.legacy, r.final, r.complete]),
      );
      for (const target of [
        { ...worker, receipt: { ...worker.receipt, taskId: "task_other" } },
        { ...worker, incarnationId: "replacement" },
        { ...worker, threadId: "different-thread" },
        { ...worker, turnId: "different-question" },
      ])
        await expect(
          readTrialReservedAnswer(f.dir, workspace, f.dir, target, input, f.inspector()),
        ).rejects.toThrow(TrialWorkerConflict);
      for (const other of [
        { ...input, questionKey: "another/scope" },
        { ...input, deliveryId: "00000000-0000-4000-8000-000000000021" },
      ])
        await expect(
          readTrialReservedAnswer(f.dir, workspace, f.dir, worker, other, f.inspector()),
        ).rejects.toThrow(TrialWorkerConflict);
      await chmod(f.path, 0o620);
      await expect(
        readTrialReservedAnswer(f.dir, workspace, f.dir, worker, input, f.inspector()),
      ).rejects.toThrow();
      await chmod(f.path, 0o600);
      const index = openWorkflowDatabase(
        await import("node:sqlite"),
        join(f.dir, "state_5.sqlite"),
      );
      try {
        index.prepare("INSERT INTO threads VALUES (?,?,?)").run("second-thread", f.path, workspace);
      } finally {
        index.close();
      }
      await expect(
        readTrialReservedAnswer(f.dir, workspace, f.dir, worker, input, f.inspector()),
      ).rejects.toThrow(TrialWorkerConflict);
    } finally {
      await rm(f.dir, { recursive: true, force: true });
    }
  });
});

describe("account's linked sessions directory", () => {
  it("uses only the canonical report inside the linked root", () => {
    const roots = ["/account/sessions", "/shared/sessions"] as const;
    expect(
      isTrialTranscriptPath(
        ...roots,
        "/account/sessions/day/report.jsonl",
        "/shared/sessions/day/report.jsonl",
      ),
    ).toBe(true);
    expect(
      isTrialTranscriptPath(
        ...roots,
        "/shared/sessions/day/report.jsonl",
        "/shared/sessions/day/report.jsonl",
      ),
    ).toBe(true);
    expect(
      isTrialTranscriptPath(...roots, "/account/sessions/day/report.jsonl", "/other/report.jsonl"),
    ).toBe(false);
    expect(
      isTrialTranscriptPath(
        ...roots,
        "/account/sessions/day/report.jsonl",
        "/shared/sessions/other.jsonl",
      ),
    ).toBe(false);
    expect(
      isTrialTranscriptPath(
        ...roots,
        "/unrelated/report.jsonl",
        "/shared/sessions/day/report.jsonl",
      ),
    ).toBe(false);
  });
});

it("pins new dispatches to the full Git host and recovers historical folder receipts", () => {
  const planned = { workspace: "/input", hostId: "repo::/temp-child" };
  expect(matchesTrialHost("repo::/temp-child", planned)).toBe(true);
  expect(matchesTrialHost("other::/temp-child", planned)).toBe(false);
  expect(matchesTrialHost("repo::/input", planned)).toBe(false);
  expect(matchesTrialHost("old-repo::/input", { workspace: "/input" })).toBe(true);
});
