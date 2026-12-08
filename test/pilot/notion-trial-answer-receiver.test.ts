import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  trialQuestionKey,
  trialScopeAnswer,
  trialScopeQuestion,
  type AttemptBinding,
  type OrcaReceipt,
  type TrialWorkerQuestion,
} from "../../src/pilot/notion-orca/orca.js";
import type { TrialAnswerTransport } from "../../src/pilot/notion-orca/trial-answer-delivery.js";
import {
  runNotionTrial,
  type NotionTrialRunOptions,
} from "../../src/pilot/notion-orca/trial-run.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  createReceiverStore,
  receiverAt,
  recordCompletedQuestion,
} from "./fixtures/answer-receiver.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const workerFor = (
  binding: AttemptBinding,
  receipt: OrcaReceipt,
  name: string,
): TrialWorkerQuestion => ({
  kind: "question",
  question: trialScopeQuestion,
  binding,
  receipt,
  hostId: "fixture-host",
  terminal: "term_fixture",
  incarnationId: "fixture-incarnation",
  threadId: "thread-" + name,
  turnId: "question-" + name,
});
function syntheticWorker(name = "one") {
  const binding = {
    projectId: "project",
    workId: "work-" + name,
    taskId: "task-" + name,
    sessionId: "session-" + name,
    attemptId: "attempt-" + name,
    instructionVersion: 1,
    dispatchKey: "dispatch-" + name,
  };
  return workerFor(
    binding,
    {
      dispatchKey: binding.dispatchKey,
      runId: "run-" + name,
      taskId: "task-" + name,
      dispatchId: "dispatch-" + name,
    },
    name,
  );
}
const answerFor = (worker: TrialWorkerQuestion, n = 10) =>
  ({
    deliveryId: id(n),
    questionKey: trialQuestionKey(worker.binding),
    version: 1,
    text: trialScopeAnswer,
  }) as const;
let dir: string, hostPath: string;
beforeEach(() => {
  const root = realpathSync(fileURLToPath(new URL("../../node_modules", import.meta.url)));
  dir = mkdtempSync(join(root, ".notion-receiver-"));
  hostPath = join(dir, "synthetic-host.sqlite");
  createReceiverStore(hostPath);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function useDb<T>(path: string, readOnly: boolean, read: (db: sqlite.DatabaseSync) => T): T {
  const db = openWorkflowDatabase(sqlite, path, { readOnly });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
function counts() {
  return useDb(hostPath, true, (db) =>
    db
      .prepare(
        `SELECT
    (SELECT count(*) FROM consumed_answer) AS receipts,
    (SELECT count(*) FROM provider_turn WHERE role='user') AS inputs`,
      )
      .get(),
  );
}
function waitingWorker() {
  const worker = syntheticWorker();
  recordCompletedQuestion(hostPath, worker);
  return worker;
}
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("host-owned conditional input from a restricted trial worker's completed question", () => {
  it("replays only the identical delivery and observes the original user turn from a newly opened receiver", async () => {
    const worker = waitingWorker(),
      input = answerFor(worker);
    await receiverAt(hostPath).sendIfWaiting(worker, input);
    const original = await receiverAt(hostPath).observe(worker);
    expect(original).toEqual({
      worker,
      nextTurn: { parentTurnId: worker.turnId, turnId: expect.any(String), role: "user", input },
    });
    await receiverAt(hostPath).sendIfWaiting(structuredClone(worker), structuredClone(input));
    await expect(
      receiverAt(hostPath).sendIfWaiting(worker, answerFor(worker, 11)),
    ).rejects.toThrow();
    const other = syntheticWorker("two");
    recordCompletedQuestion(hostPath, other);
    // This is also a valid request for an open question, but reuses the first delivery ID.
    await expect(receiverAt(hostPath).sendIfWaiting(other, answerFor(other, 10))).rejects.toThrow();
    expect(await receiverAt(hostPath).observe(other)).toEqual({ worker: other, nextTurn: null });
    expect(await receiverAt(hostPath).observe(worker)).toEqual(original);
    expect(counts()).toEqual({ receipts: 1, inputs: 1 });
  });

  it("recognizes the same accepted answer when a later turn still descends from it", async () => {
    const worker = waitingWorker(),
      input = answerFor(worker);
    await receiverAt(hostPath).sendIfWaiting(worker, input);
    const original = await receiverAt(hostPath).observe(worker);
    if (!original?.nextTurn) throw Error("Missing accepted answer");
    const successor = original.nextTurn.turnId;
    useDb(hostPath, false, (db) => {
      db.prepare("INSERT INTO provider_turn VALUES (?, 'later', ?, 'user', ?, 1)").run(
        worker.threadId,
        successor,
        JSON.stringify("later input"),
      );
      db.exec("UPDATE host_thread SET latest_turn='later'");
    });
    expect(await receiverAt(hostPath).observe(worker)).toEqual(original);
    await receiverAt(hostPath).sendIfWaiting(worker, input);
    expect(counts()).toEqual({ receipts: 1, inputs: 2 });
  });

  it.each([
    [
      "host",
      (w) => {
        w.hostId = "foreign";
      },
    ],
    [
      "terminal",
      (w) => {
        w.terminal = "term_foreign";
      },
    ],
    [
      "incarnation",
      (w) => {
        w.incarnationId = "foreign";
      },
    ],
    [
      "thread",
      (w) => {
        w.threadId = "foreign";
      },
    ],
    [
      "completed question turn",
      (w) => {
        w.turnId = "foreign";
      },
    ],
    [
      "attempt",
      (w) => {
        w.binding.attemptId = "foreign";
      },
    ],
    [
      "session",
      (w) => {
        w.binding.sessionId = "foreign";
      },
    ],
    [
      "work",
      (w) => {
        w.binding.workId = "foreign";
      },
    ],
    [
      "dispatch receipt",
      (w) => {
        w.receipt.dispatchId = "foreign";
      },
    ],
  ] satisfies [string, (w: TrialWorkerQuestion) => void][])(
    "refuses a different %s at admission",
    async (_name, change) => {
      const worker = waitingWorker(),
        candidate = structuredClone(worker);
      change(candidate);
      await expect(
        receiverAt(hostPath).sendIfWaiting(candidate, answerFor(candidate)),
      ).rejects.toThrow();
      expect(counts()).toEqual({ receipts: 0, inputs: 0 });
    },
  );

  it.each([
    { questionKey: "other/scope" },
    { version: 2 },
    { text: "영문 예시도" },
    { scope: "additional instructions" },
  ])("keeps the first question's input contract closed for %j", async (change) => {
    const worker = waitingWorker(),
      input = answerFor(worker);
    await expect(
      receiverAt(hostPath).sendIfWaiting(worker, Object.assign({}, input, change)),
    ).rejects.toThrow();
    expect(counts()).toEqual({ receipts: 0, inputs: 0 });
  });

  it.each([
    "running",
    "closed",
    "intervening turn",
    "unfinished question",
    "different question",
    "replacement incarnation",
  ])(
    "rechecks the receiver's current owner and last completed question after an earlier waiting read: %s",
    async (change) => {
      const worker = waitingWorker(),
        receiver = receiverAt(hostPath);
      expect(await receiver.observe(worker)).toEqual({ worker, nextTurn: null });
      useDb(hostPath, false, (db) => {
        switch (change) {
          case "running":
          case "closed":
            db.prepare("UPDATE host_thread SET phase=?").run(change);
            break;
          case "intervening turn":
            db.prepare(
              "INSERT INTO provider_turn VALUES (?, 'intervening', ?, 'assistant', 'null', 1)",
            ).run(worker.threadId, worker.turnId);
            db.exec("UPDATE host_thread SET latest_turn='intervening'");
            break;
          case "unfinished question":
            db.exec("UPDATE provider_turn SET completed=0");
            break;
          case "different question":
            db.prepare("UPDATE provider_turn SET body=?").run(JSON.stringify("another question"));
            break;
          case "replacement incarnation":
            db.prepare("UPDATE host_thread SET worker=?").run(
              JSON.stringify({ ...worker, incarnationId: "replaced" }),
            );
            break;
        }
      });
      await expect(receiver.sendIfWaiting(worker, answerFor(worker))).rejects.toThrow();
      expect(counts()).toEqual({ receipts: 0, inputs: 0 });
    },
  );

  it.each(["same ID", "competing ID"])(
    "serializes overlapping connections for the same predecessor: %s",
    async (kind) => {
      const worker = waitingWorker(),
        input = answerFor(worker),
        paused = barrier(),
        resume = barrier();
      const first = receiverAt(hostPath, {
        beforeCommit: async () => {
          paused.release();
          await resume.promise;
        },
      });
      const rival = receiverAt(hostPath),
        otherInput = kind === "same ID" ? input : answerFor(worker, 12);
      const writing = first.sendIfWaiting(worker, input);
      await paused.promise;
      try {
        expect(await rival.observe(worker)).toEqual({ worker, nextTurn: null });
        expect(counts()).toEqual({ receipts: 0, inputs: 0 });
        await expect(rival.sendIfWaiting(worker, otherInput)).rejects.toThrow(/locked/i);
      } finally {
        resume.release();
        await writing;
      }
      if (kind === "same ID") await rival.sendIfWaiting(worker, otherInput);
      else await expect(rival.sendIfWaiting(worker, otherInput)).rejects.toThrow();
      expect((await rival.observe(worker))?.nextTurn?.input).toEqual(input);
      expect(counts()).toEqual({ receipts: 1, inputs: 1 });
    },
  );
});

// Enter through the real controller. Only the external readiness, worker and paragraph operations are doubles.
async function openControllerTrial() {
  const config = { inboxId: id(1), workId: id(2), token: "synthetic-test-only" };
  const binding = {
    submissionId: id(3),
    pageId: id(4),
    authorizedUserId: id(5),
    confirmationNotBefore: "2026-12-01T00:00:00Z",
    instruction: {
      goal: "Compare after the scope question",
      constraints: "Two files",
      completion: "Both lines",
    },
  };
  const ready = {
    status: "ready",
    resultBlockId: id(6),
    questionBlockId: id(7),
    confirmationCommentId: id(8),
  } as const;
  const storePath = join(dir, "controller.sqlite");
  const start = vi.fn<NotionTrialRunOptions["start"]>(async (attempt) => ({
    dispatchKey: attempt.dispatchKey,
    runId: "run-fixture",
    taskId: "task-fixture",
    dispatchId: "dispatch-fixture",
  }));
  const read = vi.fn<NotionTrialRunOptions["read"]>(async (attempt, receipt) => {
    const worker = workerFor(attempt, receipt, "controller");
    recordCompletedQuestion(hostPath, worker);
    return worker;
  });
  const readAnswer = vi.fn<NonNullable<NotionTrialRunOptions["readAnswer"]>>(
    async (_config, target) => ({
      status: "verified",
      answer: {
        submissionId: id(9),
        pageId: binding.pageId,
        questionKey: target.question.key,
        version: 1,
        text: trialScopeAnswer,
        createdAt: "2026-12-02T00:00:00Z",
        editedAt: "2026-12-02T00:00:00Z",
        submitter: { kind: "person", userId: binding.authorizedUserId },
      },
    }),
  );
  const publish = vi.fn<NonNullable<NotionTrialRunOptions["publish"]>>(async () => ({
    status: "published",
    resultBlockId: ready.resultBlockId,
    patch: "acknowledged",
  }));
  const run = (port?: TrialAnswerTransport, readFollowUp?: NotionTrialRunOptions["readFollowUp"]) =>
    runNotionTrial({
      storePath,
      config,
      binding,
      workspace: { id: "synthetic-input", guide: "`demo show`", help: "demo list  목록" },
      start,
      read,
      readAnswer,
      publish,
      ...(port && { answerTransport: port }),
      ...(readFollowUp && { readFollowUp }),
      readiness: async () => ready,
      reconcileQuestion: async (_config, _target, reserve) =>
        !reserve || reserve()
          ? { status: "question-open" }
          : { status: "question-publication-pending" },
      http: async () => {
        throw Error("Unexpected HTTP in receiver trial");
      },
    });
  expect(await run()).toEqual({ status: "question-open" });
  const [attempt, receipt] = read.mock.calls[0]!;
  const worker = workerFor(attempt, receipt, "controller");
  const storedAnswer = () =>
    useDb(storePath, true, (db) =>
      db.prepare("SELECT record,send_reserved,observed FROM notion_trial_answer").get(),
    );
  return { run, worker, start, read, readAnswer, publish, storedAnswer };
}

describe("the pilot sender and a separately reopened SQLite receiver", () => {
  it.each(["after staging the receipt", "after staging the user turn"])(
    "rolls back a pre-commit interruption %s and only observes on sender restart",
    async (cut) => {
      const f = await openControllerTrial();
      const interrupt = () => {
        throw Error("Interrupted before commit");
      };
      const port = receiverAt(
        hostPath,
        cut === "after staging the receipt"
          ? { afterReceiptStaged: interrupt }
          : { beforeCommit: interrupt },
      );
      const send = vi.spyOn(port, "sendIfWaiting");
      expect(await f.run(port)).toEqual({ status: "answer-delivery-pending" });
      expect(f.storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
      expect(counts()).toEqual({ receipts: 0, inputs: 0 });
      const reopened = receiverAt(hostPath),
        resend = vi.spyOn(reopened, "sendIfWaiting");
      expect(await reopened.observe(f.worker)).toEqual({ worker: f.worker, nextTurn: null });
      expect(await f.run(reopened)).toEqual({ status: "answer-delivery-pending" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(resend).not.toHaveBeenCalled();
      expect(f.start).toHaveBeenCalledTimes(1);
      expect(f.publish).not.toHaveBeenCalled();
    },
  );

  it("observes the committed sender reservation while a competing controller sees an uncommitted receiver", async () => {
    const f = await openControllerTrial(),
      paused = barrier(),
      resume = barrier();
    const first = receiverAt(hostPath, {
      beforeCommit: async () => {
        paused.release();
        await resume.promise;
      },
    });
    const second = receiverAt(hostPath),
      firstSend = vi.spyOn(first, "sendIfWaiting"),
      secondSend = vi.spyOn(second, "sendIfWaiting");
    const active = f.run(first);
    await paused.promise;
    try {
      expect(f.storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
      expect(counts()).toEqual({ receipts: 0, inputs: 0 });
      expect(await f.run(second)).toEqual({ status: "answer-delivery-pending" });
    } finally {
      resume.release();
    }
    expect(await active).toEqual({ status: "answer-delivered" });
    expect(await f.run(second)).toEqual({ status: "answer-delivered" });
    expect(firstSend).toHaveBeenCalledTimes(1);
    expect(secondSend).not.toHaveBeenCalled();
    expect(counts()).toEqual({ receipts: 1, inputs: 1 });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.readAnswer).toHaveBeenCalledTimes(1);
  });

  it("recovers a lost reply after commit from the receiver's own history and accepts one same-turn report", async () => {
    const f = await openControllerTrial();
    let online = true;
    const host = receiverAt(hostPath, {
      afterCommit: () => {
        online = false;
        throw Error("Lost commit reply");
      },
    });
    const send = vi.spyOn(host, "sendIfWaiting");
    const port: TrialAnswerTransport = {
      sendIfWaiting: send,
      observe: async (w) => (online ? host.observe(w) : undefined),
    };
    expect(await f.run(port)).toEqual({ status: "answer-delivery-pending" });
    const saved = f.storedAnswer();
    expect(saved).toMatchObject({ send_reserved: 1, observed: null });
    const input = JSON.parse(String(saved?.record)).input;
    const fresh = receiverAt(hostPath),
      resend = vi.spyOn(fresh, "sendIfWaiting");
    const proof = await fresh.observe(f.worker);
    if (!proof?.nextTurn) throw Error("Missing synthetic next turn");
    const delivery = { worker: proof.worker, nextTurn: proof.nextTurn };
    expect(delivery.nextTurn).toMatchObject({ input, parentTurnId: f.worker.turnId, role: "user" });
    expect(await f.run(fresh)).toEqual({ status: "answer-delivered" });
    expect(JSON.parse(String(f.storedAnswer()?.observed))).toEqual(delivery);
    const report = vi.fn<NonNullable<NotionTrialRunOptions["readFollowUp"]>>(async (expected) => {
      expect(expected).toEqual(delivery);
      return {
        binding: f.worker.binding,
        receipt: f.worker.receipt,
        evidence: {
          guide: { line: 1, command: "demo show" },
          help: { line: 1, command: "demo list" },
        },
        followUp: { delivery, scope: trialScopeAnswer },
      };
    });
    expect(await f.run(fresh, report)).toEqual({ status: "published" });
    expect(await f.run(fresh, report)).toEqual({ status: "published" });
    expect(counts()).toEqual({ receipts: 1, inputs: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(resend).not.toHaveBeenCalled();
    for (const operation of [f.start, f.read, f.readAnswer, f.publish, report])
      expect(operation).toHaveBeenCalledTimes(1);
  });

  it("holds a changed terminal incarnation observed between reservation and conditional input", async () => {
    const f = await openControllerTrial(),
      host = receiverAt(hostPath);
    const port: TrialAnswerTransport = {
      observe: host.observe,
      sendIfWaiting: async (expected, input) => {
        useDb(hostPath, false, (db) =>
          db
            .prepare("UPDATE host_thread SET worker=?")
            .run(JSON.stringify({ ...f.worker, incarnationId: "replacement" })),
        );
        return host.sendIfWaiting(expected, input);
      },
    };
    expect(await f.run(port)).toEqual({ status: "held", reason: "answer-conflict" });
    expect(await f.run(receiverAt(hostPath))).toEqual({
      status: "held",
      reason: "answer-conflict",
    });
    expect(f.storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
    expect(counts()).toEqual({ receipts: 0, inputs: 0 });
    expect(f.start).toHaveBeenCalledTimes(1);
    expect(f.publish).not.toHaveBeenCalled();
  });

  it.each([
    "receipt only",
    "turn only",
    "different input",
    "different parent",
    "two successors",
    "foreign receipt",
    "missing latest turn",
    "unrelated latest turn",
    "cyclic current history",
  ])("holds an uncorroborated commit and never resends after restart: %s", async (damage) => {
    const f = await openControllerTrial();
    const host = receiverAt(hostPath, {
      afterCommit: () =>
        useDb(hostPath, false, (db) => {
          switch (damage) {
            case "receipt only":
              db.exec("DELETE FROM provider_turn WHERE role='user'");
              break;
            case "turn only":
              db.exec("DELETE FROM consumed_answer");
              break;
            case "different input":
              db.prepare(
                "UPDATE provider_turn SET body=json_set(body,'$.deliveryId',?) WHERE role='user'",
              ).run(id(99));
              break;
            case "different parent":
              db.exec("UPDATE provider_turn SET parent_turn='different' WHERE role='user'");
              break;
            case "two successors":
              db.exec(
                "INSERT INTO provider_turn SELECT thread_id,'duplicate',parent_turn,role,body,completed FROM provider_turn WHERE role='user'",
              );
              break;
            case "foreign receipt":
              db.exec(
                "UPDATE consumed_answer SET worker=json_set(worker,'$.incarnationId','different')",
              );
              break;
            case "missing latest turn":
              db.exec("UPDATE host_thread SET latest_turn='missing'");
              break;
            case "unrelated latest turn":
              db.prepare(
                "INSERT INTO provider_turn VALUES (?, 'detached', NULL, 'assistant', 'null', 1)",
              ).run(f.worker.threadId);
              db.exec("UPDATE host_thread SET latest_turn='detached'");
              break;
            case "cyclic current history":
              db.exec(
                "UPDATE provider_turn SET parent_turn=(SELECT next_turn FROM consumed_answer) WHERE role='assistant'",
              );
              break;
          }
        }),
    });
    expect(await f.run(host)).toEqual({ status: "answer-delivery-pending" });
    const fresh = receiverAt(hostPath),
      resend = vi.spyOn(fresh, "sendIfWaiting");
    const afterFault = counts();
    expect(await fresh.observe(f.worker)).toBeUndefined();
    expect(await f.run(fresh)).toEqual({ status: "answer-delivery-pending" });
    expect(f.storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
    expect(counts()).toEqual(afterFault);
    expect(resend).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  });
});
