import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { duplexPair } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notionTrialRunCommand } from "../../scripts/notion-trial-run.js";
import {
  trialScopeQuestion,
  TrialWorkerConflict,
  type AttemptBinding,
  type OrcaReceipt,
  type TrialDeliveredAnswer,
  type TrialFollowUpReport,
  type TrialWorkerQuestion,
} from "../../src/pilot/notion-orca/orca.js";
import type { NotionTrialPublicationResult } from "../../src/pilot/notion-orca/trial-publish.js";
import { trialScopeAnswer, type TrialAnswer } from "../../src/pilot/notion-orca/trial-answer.js";
import type {
  TrialAnswerObservation,
  TrialAnswerTransport,
} from "../../src/pilot/notion-orca/trial-answer-delivery.js";
import {
  readPublishedTrial,
  runNotionTrial,
  type NotionTrialRunOptions,
} from "../../src/pilot/notion-orca/trial-run.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { scopeChannelPeers } from "../../src/pilot/notion-orca/trial-scope-channel.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const config = { inboxId: id(1), workId: id(2), token: "fixture-only-token" };
const binding = {
  submissionId: id(3),
  pageId: id(4),
  authorizedUserId: id(5),
  instruction: { goal: "Compare", constraints: "Path-private example", completion: "Both lines" },
  confirmationNotBefore: "2026-12-01T11:01:00Z",
};
const ready = { status: "ready", resultBlockId: id(6), confirmationCommentId: id(7) } as const;
const workspace = {
  id: "private-workspace",
  guide: "# Guide\n`demo show`\n",
  help: "demo list  Saved help\n",
};
const evidence = {
  guide: { line: 2, command: "demo show" },
  help: { line: 1, command: "demo list" },
};
const receiptFor = (attempt: AttemptBinding): OrcaReceipt => ({
  dispatchKey: attempt.dispatchKey,
  runId: "fixture-run",
  taskId: "fixture-orca-task",
  dispatchId: "fixture-orca-dispatch",
});
const questionBlockId = id(8);
const questionFor = (binding: AttemptBinding, receipt: OrcaReceipt): TrialWorkerQuestion => ({
  kind: "question",
  question: trialScopeQuestion,
  binding,
  receipt,
  hostId: "repo::/fixture",
  terminal: "term_fixture",
  incarnationId: "incarnation-1",
  threadId: "thread-1",
  turnId: "turn-1",
});
const published = (patch: "acknowledged" | "uncertain"): NotionTrialPublicationResult => ({
  status: "published",
  resultBlockId: ready.resultBlockId,
  patch,
});
const pending = {
  status: "publication-pending",
  reason: "lookup-incomplete",
  patch: "uncertain",
} as const;
const safePublished = { status: "published" };
const safePending = { status: "publication-pending", reason: "lookup-incomplete" };

let dir: string;
let storePath: string;
beforeEach(() => {
  const root = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
  dir = mkdtempSync(join(root, ".notion-trial-"));
  storePath = join(dir, "trial.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function mocks() {
  return {
    readAnswer: vi.fn<NonNullable<NotionTrialRunOptions["readAnswer"]>>(async () => ({
      status: "waiting",
    })),
    config,
    binding,
    workspace,
    storePath,
    readiness: vi.fn<NonNullable<NotionTrialRunOptions["readiness"]>>(async () => ready),
    start: vi.fn<NotionTrialRunOptions["start"]>(async (attempt) => receiptFor(attempt)),
    read: vi.fn<NotionTrialRunOptions["read"]>(async (attempt, receipt) => ({
      binding: attempt,
      receipt,
      evidence,
    })),
    lookup: vi.fn<NonNullable<NotionTrialRunOptions["lookup"]>>(async () => undefined),
    publish: vi.fn<NonNullable<NotionTrialRunOptions["publish"]>>(async () =>
      published("acknowledged"),
    ),
    recover: vi.fn<NonNullable<NotionTrialRunOptions["recover"]>>(async () => pending),
    http: vi.fn<typeof fetch>(async () => {
      throw new Error("Unexpected fixture network request");
    }),
  };
}

function saved() {
  const db = openWorkflowDatabase(sqlite, storePath);
  try {
    return db
      .prepare(
        `
      SELECT snapshot, attempt, readiness, receipt, publication, initial_publication,
        completed_publication FROM notion_trial
    `,
      )
      .get();
  } finally {
    db.close();
  }
}

function storedQuestion() {
  const db = openWorkflowDatabase(sqlite, storePath, { readOnly: true });
  try {
    return db
      .prepare("SELECT record, block_id, patch_reserved, observed FROM notion_trial_question")
      .get();
  } finally {
    db.close();
  }
}

function storedAnswer() {
  const db = openWorkflowDatabase(sqlite, storePath, { readOnly: true });
  try {
    return db.prepare("SELECT record, send_reserved, observed FROM notion_trial_answer").get();
  } finally {
    db.close();
  }
}

it("keeps the foreground question pending when its matching IDs move to another connection", async () => {
  const trial = mocks(),
    channel = scopeChannelPeers("synthetic");
  const [first, client] = duplexPair(),
    [next, reconnected] = duplexPair();
  const frame = {
    secret: "synthetic",
    identity: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", sessionId: "session-1" },
  };
  trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
  const reconcileQuestion = vi.fn<NonNullable<NotionTrialRunOptions["reconcileQuestion"]>>();
  try {
    channel.authenticate(first, frame);
    const run = () =>
      runNotionTrial({
        ...trial,
        reconcileQuestion,
        scope: {
          channel: async () => channel,
          read: async (attempt, receipt) => {
            if (!first.destroyed) {
              const closed = once(first, "close");
              first.destroy();
              await closed;
              channel.authenticate(next, frame);
            }
            return { state: "open", worker: questionFor(attempt, receipt) };
          },
        },
      });
    expect(await run()).toEqual({ status: "report-pending" });
    expect(await run()).toEqual({ status: "report-pending" });
    expect(channel.current()).toEqual(frame.identity);
    expect(storedQuestion()).toBeUndefined();
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(reconcileQuestion).not.toHaveBeenCalled();
    expect(trial.publish).not.toHaveBeenCalled();
    expect(trial.http).not.toHaveBeenCalled();
  } finally {
    first.destroy();
    client.destroy();
    next.destroy();
    reconnected.destroy();
  }
});

async function phoneTrial() {
  const trial = mocks();
  trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
  trial.read.mockImplementation(async (attempt, receipt) => questionFor(attempt, receipt));
  const reconcileQuestion = vi.fn<NonNullable<NotionTrialRunOptions["reconcileQuestion"]>>(
    async (_config, _target, reserve) => {
      if (reserve && !reserve()) return { status: "question-publication-pending" };
      return { status: "question-open" };
    },
  );
  const run = (
    transport?: TrialAnswerTransport,
    readFollowUp?: NotionTrialRunOptions["readFollowUp"],
    observeReservedAnswer?: NotionTrialRunOptions["observeReservedAnswer"],
  ) =>
    runNotionTrial({
      ...trial,
      reconcileQuestion,
      observeReservedAnswer,
      ...(readFollowUp && { readFollowUp }),
      ...(transport && { answerTransport: transport }),
    });
  expect(await run()).toEqual({ status: "question-open" });
  const [original] = trial.start.mock.calls[0]!;
  const worker = questionFor(original, receiptFor(original));
  const answer: TrialAnswer = {
    submissionId: id(11),
    pageId: binding.pageId,
    questionKey: original.dispatchKey + "/scope",
    version: 1,
    text: trialScopeAnswer,
    createdAt: "2026-12-01T12:03:00Z",
    editedAt: "2026-12-01T12:03:00Z",
    submitter: { kind: "person", userId: binding.authorizedUserId },
  };
  trial.readAnswer.mockResolvedValue({ status: "verified", answer });
  let next: TrialAnswerObservation["nextTurn"] = null;
  const observe = vi.fn<TrialAnswerTransport["observe"]>(async () => ({ worker, nextTurn: next }));
  const accept: TrialAnswerTransport["sendIfWaiting"] = async (target, input) => {
    expect(target).toEqual(worker);
    expect(next).toBeNull();
    // The double reads its own SQLite connection while the sender is still awaiting its reply.
    const saved = storedAnswer();
    expect(saved).toMatchObject({ send_reserved: 1, observed: null });
    expect(JSON.parse(String(saved?.record))).toMatchObject({
      question: worker,
      input,
      blockId: questionBlockId,
      answer: {
        text: answer.text,
        pageId: answer.pageId,
        questionKey: answer.questionKey,
        submitter: answer.submitter,
      },
    });
    next = { role: "user", parentTurnId: worker.turnId, turnId: "next-turn", input };
  };
  const sendIfWaiting = vi.fn(accept);
  return {
    run,
    trial,
    answer,
    worker,
    reconcileQuestion,
    transport: { observe, sendIfWaiting },
    accept,
  };
}

describe("the phone answer in the original worker's next turn", () => {
  it("grants independent readers no send reservation and recovers only the previously reserved copy", async () => {
    const f = await phoneTrial();
    const observe = vi.fn<NonNullable<NotionTrialRunOptions["observeReservedAnswer"]>>(
      async (worker, input) => ({
        worker,
        nextTurn: { role: "user", parentTurnId: worker.turnId, turnId: "accepted", input },
      }),
    );
    const resume = () => f.run(undefined, undefined, observe);
    expect(await resume()).toEqual({ status: "answer-not-delivered" });
    expect(await resume()).toEqual({ status: "answer-not-delivered" });
    expect(observe).not.toHaveBeenCalled();
    expect(storedAnswer()).toMatchObject({ send_reserved: 0, observed: null });
    f.transport.sendIfWaiting.mockResolvedValue(undefined);
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivery-pending" });
    const input = f.transport.sendIfWaiting.mock.calls[0]![1];
    observe.mockRejectedValueOnce(Error("Read failed")).mockResolvedValueOnce(undefined);
    expect(await resume()).toEqual({ status: "answer-delivery-pending" });
    expect(await resume()).toEqual({ status: "answer-delivery-pending" });
    observe.mockImplementationOnce(async (worker, input) => ({
      worker,
      nextTurn: {
        role: "user",
        parentTurnId: worker.turnId,
        turnId: "accepted",
        input: { ...input, deliveryId: id(70) },
      },
    }));
    expect(await resume()).toEqual({ status: "held", reason: "answer-conflict" });
    expect(storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
    expect(await resume()).toEqual({ status: "answer-delivered" });
    expect(await resume()).toEqual({ status: "answer-delivered" });
    expect(observe).toHaveBeenCalledTimes(4);
    expect(observe).toHaveBeenLastCalledWith(f.worker, input);
    expect(JSON.parse(String(storedAnswer()?.observed))).toMatchObject({
      worker: f.worker,
      nextTurn: { input, turnId: "accepted" },
    });
    expect(f.trial.start).toHaveBeenCalledTimes(1);
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.publish).not.toHaveBeenCalled();
  });
  it("does not commit a native observation if the pinned question changed during its read", async () => {
    const f = await phoneTrial();
    f.transport.sendIfWaiting.mockResolvedValue(undefined);
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivery-pending" });
    expect(
      await f.run(undefined, undefined, async (worker, input) => {
        const db = openWorkflowDatabase(sqlite, storePath);
        try {
          db.prepare("UPDATE notion_trial_question SET block_id=? WHERE trial=1").run(id(85));
        } finally {
          db.close();
        }
        return {
          worker,
          nextTurn: { role: "user", parentTurnId: worker.turnId, turnId: "accepted", input },
        };
      }),
    ).toEqual({ status: "held", reason: "answer-conflict" });
    expect(storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
    expect(saved()?.publication).toBeNull();
    expect(f.trial.publish).not.toHaveBeenCalled();
  });
  it("reserves a copied answer once, survives a lost acknowledgement, and keeps the first row on restart", async () => {
    const f = await phoneTrial();
    f.transport.sendIfWaiting.mockImplementationOnce(async (worker, input) => {
      await f.accept(worker, input);
      f.transport.observe.mockRejectedValueOnce(Error("lost lookup"));
      throw Error("lost send reply");
    });
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivery-pending" });
    const record = storedAnswer()?.record;
    f.trial.readAnswer.mockResolvedValue({
      status: "verified",
      answer: { ...f.answer, submissionId: id(12) },
    });
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivered" });
    expect(await f.run()).toEqual({ status: "answer-delivered" });
    expect(storedAnswer()?.record).toBe(record);
    expect(JSON.parse(String(storedAnswer()?.observed))).toMatchObject({
      worker: f.worker,
      nextTurn: {
        parentTurnId: f.worker.turnId,
        turnId: "next-turn",
        role: "user",
        input: { text: trialScopeAnswer },
      },
    });
    expect(f.trial.readAnswer).toHaveBeenCalledTimes(1);
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.start).toHaveBeenCalledTimes(1);
    expect(f.trial.publish).not.toHaveBeenCalled();
  });
  it("keeps an unconnected receiver explicitly unsent, and never promotes a send receipt or uncertain send into a turn", async () => {
    const f = await phoneTrial();
    expect(await f.run()).toEqual({ status: "answer-not-delivered" });
    expect(await f.run()).toEqual({ status: "answer-not-delivered" });
    expect(storedAnswer()).toMatchObject({ send_reserved: 0, observed: null });
    f.transport.sendIfWaiting.mockResolvedValue(undefined);
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivery-pending" });
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivery-pending" });
    expect(await f.run()).toEqual({ status: "answer-delivery-pending" });
    expect(storedAnswer()).toMatchObject({ send_reserved: 1, observed: null });
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.readAnswer).toHaveBeenCalledTimes(1);
    expect(f.trial.start).toHaveBeenCalledTimes(1);
  });
  it("allows one sender when two reopened controllers verify different rows for the same question", async () => {
    const f = await phoneTrial();
    const both = deferred<void>(),
      release = deferred<void>();
    let reads = 0;
    f.trial.readAnswer.mockImplementation(async () => {
      const n = ++reads;
      if (n === 2) both.resolve();
      await release.promise;
      return { status: "verified", answer: { ...f.answer, submissionId: id(10 + n) } };
    });
    const a = f.run(f.transport),
      b = f.run(f.transport);
    await both.promise;
    release.resolve();
    await Promise.all([a, b]);
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivered" });
    expect([id(11), id(12)]).toContain(
      JSON.parse(String(storedAnswer()?.record)).answer.submissionId,
    );
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.start).toHaveBeenCalledTimes(1);
    expect(f.trial.publish).not.toHaveBeenCalled();
  });
  it.each(["thread", "attempt", "receipt", "host", "incarnation", "question turn"])(
    "withholds the send for a different %s",
    async (field) => {
      const f = await phoneTrial(),
        other = structuredClone(f.worker);
      if (field === "thread") other.threadId = "other";
      if (field === "host") other.hostId = "other";
      if (field === "incarnation") other.incarnationId = "other";
      if (field === "question turn") other.turnId = "other";
      if (field === "attempt") other.binding.attemptId = "other";
      if (field === "receipt") other.receipt.dispatchId = "other";
      f.transport.observe.mockResolvedValue({ worker: other, nextTurn: null });
      expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
      expect(f.transport.sendIfWaiting).not.toHaveBeenCalled();
      expect(storedAnswer()).toMatchObject({ send_reserved: 0, observed: null });
    },
  );
  it("holds when the receiver's original incarnation changes between observation and conditional input", async () => {
    const f = await phoneTrial();
    const changed = { ...f.worker, incarnationId: "replacement" };
    let consumed = 0;
    f.transport.sendIfWaiting.mockImplementationOnce(async (expected, input) => {
      f.transport.observe.mockResolvedValue({ worker: changed, nextTurn: null });
      if (expected.incarnationId !== changed.incarnationId)
        throw Error("Conditional input refused");
      consumed++;
      await f.accept(expected, input);
    });
    expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
    expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
    expect(consumed).toBe(0);
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.start).toHaveBeenCalledTimes(1);
  });
  it.each(["wrong parent", "old turn", "other input", "foreign thread"])(
    "requires a corroborating user input and next turn after sending: %s",
    async (field) => {
      const f = await phoneTrial();
      f.transport.sendIfWaiting.mockImplementationOnce(async (worker, input) => {
        const view: TrialAnswerObservation = {
          worker,
          nextTurn: { role: "user", turnId: "next", parentTurnId: worker.turnId, input },
        };
        if (field === "wrong parent") view.nextTurn!.parentTurnId = "other";
        if (field === "old turn") view.nextTurn!.turnId = worker.turnId;
        if (field === "other input") view.nextTurn!.input.questionKey = "other";
        if (field === "foreign thread") view.worker.threadId = "other";
        f.transport.observe.mockResolvedValue(view);
      });
      expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
      expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
      expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
      expect(storedAnswer()?.observed).toBeNull();
    },
  );
  it("holds an invalid or unrelated submission at the controller boundary before claiming it", async () => {
    const f = await phoneTrial();
    for (const change of [
      { questionKey: "old" },
      { pageId: id(30) },
      { version: 2 },
      { text: "other" },
      { submitter: { kind: "person", userId: id(29) } },
    ]) {
      f.trial.readAnswer.mockResolvedValueOnce({
        status: "verified",
        answer: { ...f.answer, ...change } as TrialAnswer,
      });
      expect(await f.run(f.transport)).toEqual({ status: "held", reason: "answer-conflict" });
      expect(storedAnswer()).toBeUndefined();
    }
    expect(f.transport.observe).not.toHaveBeenCalled();
    expect(f.transport.sendIfWaiting).not.toHaveBeenCalled();
  });
});

function scopedReport(delivery: TrialDeliveredAnswer): TrialFollowUpReport {
  return {
    binding: structuredClone(delivery.worker.binding),
    receipt: structuredClone(delivery.worker.receipt),
    evidence: structuredClone(evidence),
    followUp: { delivery: structuredClone(delivery), scope: trialScopeAnswer },
  };
}

describe("the original worker's answer-scoped comparison", () => {
  it("requires a separately observed next-turn input before reading any report", async () => {
    const f = await phoneTrial();
    const readReport = vi.fn(async (delivery: TrialDeliveredAnswer) => scopedReport(delivery));
    expect(await f.run(undefined, readReport)).toEqual({ status: "answer-not-delivered" });
    f.transport.sendIfWaiting.mockResolvedValue(undefined);
    expect(await f.run(f.transport, readReport)).toEqual({ status: "answer-delivery-pending" });
    expect(await f.run(f.transport, readReport)).toEqual({ status: "answer-delivery-pending" });
    expect(readReport).not.toHaveBeenCalled();
    expect(saved()?.publication).toBeNull();
    expect(f.trial.publish).not.toHaveBeenCalled();
  });

  it("rejects mismatched worker, successor, answer, scope and two-file evidence before reserving a result", async () => {
    const f = await phoneTrial();
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivered" });
    expect(await f.run(undefined, async () => undefined)).toEqual({ status: "report-pending" });
    const invalid = { status: "held", reason: "report-invalid" };
    expect(
      await f.run(undefined, async () => {
        throw new TrialWorkerConflict();
      }),
    ).toEqual(invalid);
    for (const change of [
      (r) => {
        r.binding.attemptId = "other-attempt";
      },
      (r) => {
        r.receipt.dispatchId = "other-dispatch";
      },
      (r) => {
        r.followUp.delivery.worker.binding.sessionId = "other-session";
      },
      (r) => {
        r.followUp.delivery.worker.receipt.taskId = "other-task";
      },
      (r) => {
        r.followUp.delivery.worker.hostId = "other-host";
      },
      (r) => {
        r.followUp.delivery.worker.terminal = "term_other";
      },
      (r) => {
        r.followUp.delivery.worker.incarnationId = "other-incarnation";
      },
      (r) => {
        r.followUp.delivery.worker.threadId = "other-thread";
      },
      (r) => {
        r.followUp.delivery.worker.turnId = "other-question";
      },
      (r) => {
        r.followUp.delivery.nextTurn.parentTurnId = "other-parent";
      },
      (r) => {
        r.followUp.delivery.nextTurn.turnId = "other-successor";
      },
      (r) => {
        r.followUp.delivery.nextTurn.input.deliveryId = id(29);
      },
      (r) => {
        r.followUp.delivery.nextTurn.input.questionKey = "stale-key";
      },
      (r) => {
        Object.assign(r.followUp.delivery.nextTurn.input, { version: 2 });
      },
      (r) => {
        Object.assign(r.followUp, { scope: "영문 예시도 검토" });
      },
      (r) => {
        r.evidence.guide.line++;
      },
      (r) => {
        r.evidence.help.line++;
      },
      (r) => {
        r.evidence.guide.command = "demo list";
      },
      (r) => {
        r.evidence.help.command = "demo show";
      },
      (r) => {
        Reflect.deleteProperty(r, "followUp");
      },
    ] satisfies ((report: TrialFollowUpReport) => void)[]) {
      expect(
        await f.run(undefined, async (d) => {
          const report = scopedReport(d);
          change(report);
          return report;
        }),
      ).toEqual(invalid);
    }
    expect(saved()?.publication).toBeNull();
    expect(f.trial.publish).not.toHaveBeenCalled();
    expect(await f.run(undefined, async (d) => scopedReport(d))).toEqual(safePublished);
    expect(f.trial.start).toHaveBeenCalledTimes(1);
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(f.trial.read).toHaveBeenCalledTimes(1);
  });

  it("pins one accepted report under concurrent observation, and recovers a lost publication without another worker read", async () => {
    const f = await phoneTrial();
    expect(await f.run(f.transport)).toEqual({ status: "answer-delivered" });
    const stored = storedAnswer();
    const delivery = JSON.parse(String(stored?.observed)) as TrialDeliveredAnswer;
    const both = deferred<void>();
    let readers = 0;
    const readReport = vi.fn(async (d: TrialDeliveredAnswer) => {
      if (++readers === 2) both.resolve();
      await both.promise;
      return scopedReport(d);
    });
    f.trial.publish.mockImplementationOnce(async (_config, publication) => {
      expect(publication.acceptedReport).toEqual(scopedReport(delivery));
      expect(JSON.parse(String(saved()?.publication))).toEqual(publication);
      expect(saved()?.completed_publication).toBeNull();
      throw Error("lost remote response");
    });
    const results = await Promise.all([f.run(undefined, readReport), f.run(undefined, readReport)]);
    expect(results).toEqual([safePending, safePending]);
    expect(f.trial.publish).toHaveBeenCalledTimes(1);
    expect(await readPublishedTrial(storePath, config, binding)).toBeUndefined();
    f.trial.recover.mockResolvedValue(published("uncertain"));
    expect(await f.run(f.transport, readReport)).toEqual(safePublished);
    expect(await f.run(f.transport, readReport)).toEqual(safePublished);
    expect(readReport).toHaveBeenCalledTimes(2);
    expect(f.trial.recover).toHaveBeenCalledTimes(1);
    expect(f.trial.readAnswer).toHaveBeenCalledTimes(1);
    expect(f.transport.sendIfWaiting).toHaveBeenCalledTimes(1);
    expect(storedAnswer()).toEqual(stored);
    expect(await readPublishedTrial(storePath, config, binding)).toEqual({
      dispatchKey: f.worker.binding.dispatchKey,
    });
    const db = openWorkflowDatabase(sqlite, storePath);
    try {
      db.exec(
        "UPDATE notion_trial_answer SET observed=json_set(observed,'$.nextTurn.turnId','foreign-turn')",
      );
    } finally {
      db.close();
    }
    await expect(readPublishedTrial(storePath, config, binding)).rejects.toThrow();
    expect(await f.run(undefined, readReport)).toEqual({
      status: "held",
      reason: "invalid-publication",
    });
    expect(f.trial.publish).toHaveBeenCalledTimes(1);
  });

  it.each(["delivery", "attempt"])(
    "checks the durable %s again at the instant the result is reserved",
    async (changed) => {
      const f = await phoneTrial();
      expect(await f.run(f.transport)).toEqual({ status: "answer-delivered" });
      const reading = deferred<void>(),
        release = deferred<void>();
      const result = f.run(undefined, async (d) => {
        reading.resolve();
        await release.promise;
        return scopedReport(d);
      });
      await reading.promise;
      const db = openWorkflowDatabase(sqlite, storePath);
      try {
        if (changed === "delivery") db.exec("UPDATE notion_trial_answer SET observed=NULL");
        else db.exec("UPDATE notion_trial SET attempt=json_set(attempt,'$.attemptId','replaced')");
      } finally {
        db.close();
      }
      release.resolve();
      expect(await result).toEqual({ status: "held", reason: "binding-mismatch" });
      expect(saved()?.publication).toBeNull();
      expect(f.trial.publish).not.toHaveBeenCalled();
    },
  );

  it("requires the question record for a scoped report and still accepts an ordinary comparison without a question", async () => {
    const trial = mocks();
    trial.read.mockImplementationOnce(async (binding, receipt) => {
      const worker = questionFor(binding, receipt);
      return scopedReport({
        worker,
        nextTurn: {
          parentTurnId: worker.turnId,
          turnId: "next",
          role: "user",
          input: {
            deliveryId: id(29),
            questionKey: binding.dispatchKey + "/scope",
            version: 1,
            text: trialScopeAnswer,
          },
        },
      });
    });
    expect(await runNotionTrial(trial)).toEqual({ status: "held", reason: "report-invalid" });
    expect(saved()?.publication).toBeNull();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
  });
});

describe("one-shot trial controller", () => {
  it("reads the same published receipt after cleanup without starting or publishing again", async () => {
    const trial = mocks();
    expect(await readPublishedTrial(storePath, config, binding)).toBeUndefined();
    trial.read.mockResolvedValueOnce(undefined);
    expect(await runNotionTrial(trial)).toEqual({ status: "report-pending" });
    expect(await readPublishedTrial(storePath, config, binding)).toBeUndefined();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(await readPublishedTrial(storePath, config, binding)).toEqual({
      dispatchKey: trial.start.mock.calls[0]?.[0].dispatchKey,
    });
    await expect(
      readPublishedTrial(storePath, config, { ...binding, pageId: id(15) }),
    ).rejects.toThrow();
    await expect(
      readPublishedTrial(storePath, { ...config, inboxId: id(16) }, binding),
    ).rejects.toThrow();
    const db = openWorkflowDatabase(sqlite, storePath);
    try {
      db.prepare(
        "UPDATE notion_trial SET completed_publication=json_set(completed_publication,'$.resultBlockId',?)",
      ).run(id(20));
    } finally {
      db.close();
    }
    await expect(readPublishedTrial(storePath, config, binding)).rejects.toThrow();
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
  });

  it("returns the CLI publication receipt when the original input directory and checkout are gone", async () => {
    const project = join(dir, "projects", "notion-orca-pilot");
    const state = join(project, "live-trial");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(project, ".env"),
      [
        "NOTION_TOKEN=" + config.token,
        "NOTION_INBOX_DATA_SOURCE_ID=" + config.inboxId,
        "NOTION_WORK_DATA_SOURCE_ID=" + config.workId,
      ].join("\n"),
      { mode: 0o600 },
    );
    writeFileSync(join(project, "pilot-trial-binding.json"), JSON.stringify(binding), {
      mode: 0o600,
    });
    const trial = { ...mocks(), storePath: join(state, "trial.sqlite") };
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    vi.stubEnv("ADDE_HOME", dir);
    const http = vi.fn<typeof fetch>(() => {
      throw Error("Unexpected network call");
    });
    vi.stubGlobal("fetch", http);
    try {
      const output = vi.fn();
      expect(await notionTrialRunCommand(["--project", "notion-orca-pilot"], output)).toBe(0);
      expect(output.mock.calls).toEqual([['{"status":"published"}']]);
      expect(http).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("persists the first question before sending, then reopens and observes only its original paragraph", async () => {
    const trial = mocks();
    trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
    trial.read.mockImplementationOnce(async (attempt, receipt) => questionFor(attempt, receipt));
    const reconcileQuestion = vi.fn<NonNullable<NotionTrialRunOptions["reconcileQuestion"]>>(
      async (_config, target, reserve) => {
        expect(target).toMatchObject({
          binding,
          questionBlockId,
          resultBlockId: ready.resultBlockId,
          confirmationCommentId: ready.confirmationCommentId,
        });
        if (reserve) {
          const original = trial.start.mock.calls[0]![0];
          const row = storedQuestion();
          expect(row).toMatchObject({ block_id: questionBlockId, patch_reserved: 0, observed: 0 });
          expect(JSON.parse(String(row?.record))).toEqual({
            key: original.dispatchKey + "/scope",
            version: 1,
            pageId: binding.pageId,
            worker: questionFor(original, receiptFor(original)),
          });
          expect(reserve()).toBe(true);
          expect(storedQuestion()?.patch_reserved).toBe(1);
          return { status: "question-publication-pending" };
        }
        return { status: "question-open" };
      },
    );
    const run = () => runNotionTrial({ ...trial, reconcileQuestion });
    expect(await run()).toEqual({ status: "question-publication-pending" });
    const record = storedQuestion()?.record;
    expect(await run()).toEqual({ status: "question-open" });
    expect(await run()).toEqual({ status: "question-open" });
    expect(storedQuestion()).toMatchObject({ record, observed: 1 });
    expect(await readPublishedTrial(storePath, config, binding)).toBeUndefined();
    expect(
      await runNotionTrial({
        ...trial,
        reconcileQuestion,
        binding: { ...binding, pageId: id(100) },
      }),
    ).toEqual({ status: "held", reason: "binding-mismatch" });
    const db = openWorkflowDatabase(sqlite, storePath);
    try {
      db.exec("UPDATE notion_trial_question SET record = json_set(record, '$.version', 2)");
    } finally {
      db.close();
    }
    expect(await run()).toEqual({ status: "held", reason: "invalid-publication" });
    expect(reconcileQuestion).toHaveBeenCalledTimes(3);
    expect(trial.read).toHaveBeenCalledTimes(1);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).not.toHaveBeenCalled();
    expect(saved()?.publication).toBeNull();
  });

  it("holds a question with a different attempt or receipt before reserving a paragraph", async () => {
    const trial = mocks();
    trial.read
      .mockImplementationOnce(async (attempt, receipt) =>
        questionFor({ ...attempt, attemptId: "other" }, receipt),
      )
      .mockImplementationOnce(async (attempt, receipt) =>
        questionFor(attempt, { ...receipt, dispatchId: "other" }),
      );
    for (let i = 0; i < 2; i++) {
      expect(await runNotionTrial(trial)).toEqual({ status: "held", reason: "report-invalid" });
      expect(storedQuestion()).toBeUndefined();
    }
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).not.toHaveBeenCalled();
    expect(trial.http).not.toHaveBeenCalled();
  });

  it("holds an ambiguous or replaced worker observation without disclosing its diagnostics", async () => {
    const trial = mocks();
    trial.read.mockRejectedValueOnce(new TrialWorkerConflict("private fixture diagnostics"));
    expect(await runNotionTrial(trial)).toEqual({ status: "held", reason: "report-invalid" });
    expect(storedQuestion()).toBeUndefined();
    expect(trial.publish).not.toHaveBeenCalled();
  });

  it("recognizes the question a concurrent sender posted during the original paragraph read", async () => {
    const trial = mocks();
    trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
    trial.read.mockImplementation(async (attempt, receipt) => questionFor(attempt, receipt));
    const reading = deferred<void>();
    const sent = deferred<void>();
    const reconcileQuestion = vi
      .fn<NonNullable<NotionTrialRunOptions["reconcileQuestion"]>>()
      .mockImplementationOnce(async () => {
        reading.resolve();
        await sent.promise;
        return { status: "held", reason: "question-conflict" };
      })
      .mockImplementationOnce(async (_config, _target, reserve) => {
        if (!reserve?.()) throw Error("Expected first send");
        return { status: "question-open" };
      })
      .mockResolvedValue({ status: "question-open" });
    const run = () => runNotionTrial({ ...trial, reconcileQuestion });
    const first = run();
    await reading.promise;
    expect(await run()).toEqual({ status: "question-open" });
    sent.resolve();
    expect(await first).toEqual({ status: "question-open" });
    expect(reconcileQuestion.mock.calls[2]?.[2]).toBeUndefined();
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.read).toHaveBeenCalledTimes(1);
    expect(trial.publish).not.toHaveBeenCalled();
  });

  it("keeps a previously completed result receipt readable with the original database schema", async () => {
    const trial = mocks();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    const original = saved();
    const db = openWorkflowDatabase(sqlite, storePath);
    try {
      db.exec("DROP TABLE notion_trial_question");
    } finally {
      db.close();
    }
    expect(await readPublishedTrial(storePath, config, binding)).toEqual({
      dispatchKey: trial.start.mock.calls[0]![0].dispatchKey,
    });
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(saved()).toEqual(original);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
  });

  it("reopens a pre-question database, preserves its receipt and pins a missing slot only on the original confirmation", async () => {
    const trial = mocks();
    trial.read.mockResolvedValueOnce(undefined);
    expect(await runNotionTrial(trial)).toEqual({ status: "report-pending" });
    const original = saved();
    const db = openWorkflowDatabase(sqlite, storePath);
    try {
      db.exec("DROP TABLE notion_trial_question");
    } finally {
      db.close();
    }
    trial.read.mockImplementationOnce(async (attempt, receipt) => questionFor(attempt, receipt));
    trial.readiness
      .mockResolvedValueOnce({ ...ready, questionBlockId, confirmationCommentId: id(10) })
      .mockResolvedValueOnce({ ...ready, questionBlockId });
    expect(await runNotionTrial(trial)).toEqual({
      status: "held",
      reason: "confirmation-required",
    });
    expect(storedQuestion()).toMatchObject({ block_id: null, patch_reserved: 0 });
    expect(
      await runNotionTrial({
        ...trial,
        reconcileQuestion: async (_config, target, reserve) => {
          expect(target.questionBlockId).toBe(questionBlockId);
          expect(reserve?.()).toBe(true);
          return { status: "question-open" };
        },
      }),
    ).toEqual({ status: "question-open" });
    expect(saved()).toEqual(original);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.read).toHaveBeenCalledTimes(2);
    expect(trial.publish).not.toHaveBeenCalled();
  });

  it("pins the initial inputs, records the receipt before reading, and records acceptance before publishing", async () => {
    const trial = mocks();
    trial.readiness.mockImplementationOnce(async () => {
      const row = saved();
      expect(JSON.parse(String(row?.snapshot))).toEqual({
        inboxId: config.inboxId,
        workId: config.workId,
        binding,
        workspace,
      });
      expect(row?.attempt).toBeTypeOf("string");
      expect(row?.readiness).toBeNull();
      expect(statSync(storePath).mode & 0o777).toBe(0o600);
      return ready;
    });
    trial.start.mockImplementationOnce(async (attempt, pinned) => {
      expect(JSON.parse(String(saved()?.attempt))).toEqual(attempt);
      expect(JSON.parse(String(saved()?.readiness))).toEqual(ready);
      expect(pinned).toEqual(ready);
      expect(Object.values(attempt)).not.toContain(binding.pageId);
      expect(Object.values(attempt)).not.toContain(binding.submissionId);
      return receiptFor(attempt);
    });
    trial.read.mockImplementationOnce(async (attempt, receipt) => {
      expect(JSON.parse(String(saved()?.receipt))).toEqual(receipt);
      return { binding: attempt, receipt, evidence };
    });
    trial.publish.mockImplementationOnce(async (_config, publication) => {
      expect(JSON.parse(String(saved()?.publication))).toEqual(publication);
      expect(publication).toMatchObject({
        binding,
        resultBlockId: ready.resultBlockId,
        confirmationCommentId: ready.confirmationCommentId,
      });
      return published("acknowledged");
    });
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.readiness).toHaveBeenCalledTimes(1);
    expect(trial.read).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
    expect(trial.lookup).not.toHaveBeenCalled();
    expect(trial.recover).not.toHaveBeenCalled();
  });

  it("holds without confirmation and rechecks the first binding without replacing the attempt", async () => {
    const trial = mocks();
    trial.readiness.mockResolvedValueOnce({ status: "held", reason: "confirmation-required" });
    expect(await runNotionTrial(trial)).toEqual({
      status: "held",
      reason: "confirmation-required",
    });
    expect(trial.start).not.toHaveBeenCalled();
    expect(trial.lookup).not.toHaveBeenCalled();
    const first = saved();
    trial.readiness.mockResolvedValueOnce({ status: "held", reason: "confirmation-text-mismatch" });
    expect(await runNotionTrial(trial)).toEqual({
      status: "held",
      reason: "confirmation-text-mismatch",
    });
    expect(saved()).toEqual(first);
    expect(trial.start).not.toHaveBeenCalled();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(saved()?.attempt).toBe(first?.attempt);
    expect(saved()?.snapshot).toBe(first?.snapshot);
  });

  it("retains an unconfirmed start and reads only after observing that exact original receipt", async () => {
    const trial = mocks();
    trial.start.mockRejectedValueOnce(new Error(`${config.token}:${binding.pageId}`));
    expect(await runNotionTrial(trial)).toEqual({ status: "dispatch-uncertain" });
    expect(trial.lookup).not.toHaveBeenCalled();
    expect(await runNotionTrial(trial)).toEqual({ status: "dispatch-uncertain" });
    trial.lookup.mockResolvedValueOnce({
      dispatchKey: "another-attempt",
      runId: "run",
      taskId: "task",
      dispatchId: "dispatch",
    });
    expect(await runNotionTrial(trial)).toEqual({ status: "dispatch-uncertain" });
    expect(trial.read).not.toHaveBeenCalled();
    trial.lookup.mockImplementationOnce(async (attempt) => {
      expect(attempt).toEqual(trial.start.mock.calls[0]?.[0]);
      return receiptFor(attempt);
    });
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.read).toHaveBeenCalledTimes(1);
  });

  it("accepts only a valid matching attempt, receipt, and independently verified report", async () => {
    const trial = mocks();
    trial.read.mockRejectedValueOnce(new Error(`Receipt: ${config.token}`));
    expect(await runNotionTrial(trial)).toEqual({ status: "report-pending" });
    trial.read.mockResolvedValueOnce(undefined);
    expect(await runNotionTrial(trial)).toEqual({ status: "report-pending" });
    const badReports: NonNullable<NotionTrialRunOptions["read"]>[] = [
      async (attempt, receipt) => ({
        binding: attempt,
        receipt,
        evidence: { ...evidence, guide: { line: 0, command: "demo show" } },
      }),
      async (attempt, receipt) => ({
        binding: { ...attempt, instructionVersion: 2 },
        receipt,
        evidence,
      }),
      async (attempt, receipt) => ({
        binding: attempt,
        receipt: { ...receipt, taskId: "foreign-task" },
        evidence,
      }),
      async (attempt, receipt) => ({
        binding: attempt,
        receipt,
        evidence: { ...evidence, help: { line: 2, command: "demo list" } },
      }),
    ];
    for (const report of badReports) {
      trial.read.mockImplementationOnce(report);
      expect(await runNotionTrial(trial)).toEqual({ status: "held", reason: "report-invalid" });
      expect(saved()?.publication).toBeNull();
    }
    expect(trial.publish).not.toHaveBeenCalled();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
  });

  it("observes an uncertain write without issuing another patch and preserves its initial evidence", async () => {
    const trial = mocks();
    trial.publish.mockResolvedValueOnce({
      status: "publication-pending",
      reason: "rate-limited",
      patch: "uncertain",
      retryAfterSeconds: 30,
    });
    expect(await runNotionTrial(trial)).toEqual({
      status: "publication-pending",
      reason: "rate-limited",
    });
    const initial = saved();
    expect(JSON.parse(String(initial?.initial_publication))).toMatchObject({
      reason: "rate-limited",
      retryAfterSeconds: 30,
    });
    expect(await runNotionTrial(trial)).toEqual(safePending);
    trial.recover.mockResolvedValueOnce(published("uncertain"));
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(saved()?.initial_publication).toBe(initial?.initial_publication);
    expect(JSON.parse(String(saved()?.completed_publication))).toEqual(published("uncertain"));
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.read).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
    expect(trial.recover).toHaveBeenCalledTimes(2);
    expect(trial.recover.mock.calls[1]?.[1]).toEqual(trial.publish.mock.calls[0]?.[1]);
  });

  it("uses read-only recovery when reopened during the original publication before its outcome is saved", async () => {
    const trial = mocks();
    const started = deferred<void>();
    const response = deferred<NotionTrialPublicationResult>();
    trial.publish.mockImplementationOnce(async () => {
      started.resolve();
      return response.promise;
    });
    const first = runNotionTrial(trial);
    await started.promise;
    expect(saved()?.initial_publication).toBeNull();
    trial.recover.mockResolvedValueOnce(published("uncertain"));
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    response.resolve(pending);
    expect(await first).toEqual(safePending);
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    expect(JSON.parse(String(saved()?.initial_publication))).toEqual(pending);
    expect(JSON.parse(String(saved()?.completed_publication))).toEqual(published("uncertain"));
    expect(trial.publish).toHaveBeenCalledTimes(1);
    expect(trial.recover).toHaveBeenCalledTimes(1);
  });

  it("upgrades only the same unassigned attempt and prevents a stale confirmation from reserving its old binding", async () => {
    const trial = mocks();
    const scope = { channel: vi.fn(), read: vi.fn() };
    const opts = { ...trial, scope };
    const started = deferred<void>(),
      release = deferred<void>();
    trial.readiness
      .mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return { ...ready, questionBlockId };
      })
      .mockResolvedValue({ status: "held", reason: "confirmation-required" });
    const old = runNotionTrial(opts);
    await started.promise;
    const before = saved()!;
    const strict = {
      ...opts,
      binding: { ...binding, answerConfirmation: "direct-comment" as const },
    };
    expect(
      await runNotionTrial({ ...strict, binding: { ...strict.binding, pageId: id(80) } }),
    ).toEqual({ status: "held", reason: "binding-mismatch" });
    expect(await runNotionTrial(strict)).toEqual({ status: "confirmation-pending" });
    expect(saved()).toMatchObject({
      attempt: before.attempt,
      readiness: null,
      receipt: null,
      publication: null,
    });
    expect(JSON.parse(String(saved()!.snapshot)).binding.answerConfirmation).toBe("direct-comment");
    release.resolve();
    expect(await old).toEqual({ status: "dispatch-uncertain" });
    expect(await runNotionTrial(opts)).toEqual({ status: "held", reason: "binding-mismatch" });
    expect(trial.start).not.toHaveBeenCalled();
    trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
    expect(await runNotionTrial(strict)).toEqual({ status: "report-pending" });
    expect(trial.start.mock.calls[0]![0]).toEqual(JSON.parse(String(before.attempt)));
    expect(trial.start).toHaveBeenCalledTimes(1);
  });

  it("keeps a previously completed binding readable and rejects a late change of answer policy", async () => {
    const trial = mocks();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    const before = saved();
    expect(
      await runNotionTrial({
        ...trial,
        binding: { ...binding, answerConfirmation: "direct-comment" },
      }),
    ).toEqual({ status: "held", reason: "binding-mismatch" });
    expect(saved()).toEqual(before);
    expect(await readPublishedTrial(storePath, config, binding)).toBeDefined();
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
  });

  it("lets only one of two concurrent confirmations reserve a new dispatch", async () => {
    const trial = mocks();
    const bothReady = deferred<void>();
    const confirm = deferred<void>();
    let confirmations = 0;
    trial.readiness.mockImplementation(async () => {
      if (++confirmations === 2) bothReady.resolve();
      await confirm.promise;
      return ready;
    });
    trial.read.mockResolvedValue(undefined);
    const first = runNotionTrial(trial);
    const second = runNotionTrial(trial);
    await bothReady.promise;
    confirm.resolve();
    expect(await Promise.all([first, second])).toEqual(
      expect.arrayContaining([{ status: "dispatch-uncertain" }, { status: "report-pending" }]),
    );
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.lookup).not.toHaveBeenCalled();
  });

  it("allows concurrent observers but reserves start and the first publication once", async () => {
    const trial = mocks();
    const enteredStart = deferred<void>();
    const startReply = deferred<void>();
    trial.start.mockImplementationOnce(async (attempt) => {
      enteredStart.resolve();
      await startReply.promise;
      return receiptFor(attempt);
    });
    trial.read.mockResolvedValueOnce(undefined);
    const starting = runNotionTrial(trial);
    await enteredStart.promise;
    expect(await runNotionTrial(trial)).toEqual({ status: "dispatch-uncertain" });
    startReply.resolve();
    expect(await starting).toEqual({ status: "report-pending" });

    const bothReading = deferred<void>();
    const readReply = deferred<void>();
    let readers = 0;
    trial.read.mockImplementation(async (attempt, receipt) => {
      if (++readers === 2) bothReading.resolve();
      await readReply.promise;
      return { binding: attempt, receipt, evidence };
    });
    const first = runNotionTrial(trial);
    const second = runNotionTrial(trial);
    await bothReading.promise;
    readReply.resolve();
    expect(await Promise.all([first, second])).toEqual(
      expect.arrayContaining([safePublished, safePending]),
    );
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).toHaveBeenCalledTimes(1);
    expect(trial.recover).not.toHaveBeenCalled();
  });

  it("uses one send reservation across simultaneous question readers and excludes an in-flight result", async () => {
    const trial = mocks();
    trial.readiness.mockResolvedValue({ ...ready, questionBlockId });
    trial.read.mockResolvedValueOnce(undefined);
    expect(await runNotionTrial(trial)).toEqual({ status: "report-pending" });
    const readingReport = deferred<void>();
    const finishReport = deferred<void>();
    trial.read
      .mockImplementationOnce(async (attempt, receipt) => {
        readingReport.resolve();
        await finishReport.promise;
        return { binding: attempt, receipt, evidence };
      })
      .mockImplementation(async (attempt, receipt) => questionFor(attempt, receipt));
    const report = runNotionTrial(trial);
    await readingReport.promise;

    const bothReading = deferred<void>();
    const resume = deferred<void>();
    let readers = 0,
      sends = 0;
    const reconcileQuestion: NonNullable<NotionTrialRunOptions["reconcileQuestion"]> = async (
      _config,
      _target,
      reserve,
    ) => {
      if (++readers === 2) bothReading.resolve();
      await resume.promise;
      if (reserve?.()) {
        sends++;
        return { status: "question-open" };
      }
      return { status: "question-publication-pending" };
    };
    const first = runNotionTrial({ ...trial, reconcileQuestion });
    const second = runNotionTrial({ ...trial, reconcileQuestion });
    await bothReading.promise;
    finishReport.resolve();
    expect(await report).toEqual({ status: "held", reason: "binding-mismatch" });
    resume.resolve();
    expect(await Promise.all([first, second])).toEqual(
      expect.arrayContaining([
        { status: "question-open" },
        { status: "question-publication-pending" },
      ]),
    );
    expect(sends).toBe(1);
    expect(storedQuestion()).toMatchObject({ patch_reserved: 1, observed: 1 });
    expect(saved()?.publication).toBeNull();
    expect(trial.start).toHaveBeenCalledTimes(1);
    expect(trial.publish).not.toHaveBeenCalled();
  });

  it("blocks changed snapshots or colliding bindings and recognizes equivalent Notion IDs", async () => {
    const trial = mocks();
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    for (const change of [
      { workspace: { ...workspace, guide: `# edited\n${workspace.guide}` } },
      { workspace: { ...workspace, id: "somewhere-else" } },
      { binding: { ...binding, instruction: { ...binding.instruction, constraints: "changed" } } },
      { binding: { ...binding, submissionId: id(10) } },
      { binding: { ...binding, pageId: id(10) } },
      { binding: { ...binding, pageId: id(10), submissionId: id(11) } },
      { config: { ...config, workId: id(10) } },
    ]) {
      expect(await runNotionTrial({ ...trial, ...change })).toEqual({
        status: "held",
        reason: "binding-mismatch",
      });
    }
    expect(
      await runNotionTrial({
        ...trial,
        binding: { ...binding, pageId: binding.pageId.replaceAll("-", "") },
      }),
    ).toEqual(safePublished);
    expect(trial.readiness).toHaveBeenCalledTimes(1);
    expect(trial.start).toHaveBeenCalledTimes(1);
  });

  it("rejects a directory or database that could expose the trial snapshot", async () => {
    const trial = mocks();
    chmodSync(dir, 0o755);
    expect(await runNotionTrial(trial)).toEqual({ status: "incomplete" });
    expect(trial.readiness).not.toHaveBeenCalled();
    chmodSync(dir, 0o700);
    expect(await runNotionTrial(trial)).toEqual(safePublished);
    const symlink = join(dir, "linked.db");
    symlinkSync(storePath, symlink);
    expect(await runNotionTrial({ ...trial, storePath: symlink })).toEqual({
      status: "incomplete",
    });
    linkSync(storePath, join(dir, "hardlinked.db"));
    expect(await runNotionTrial(trial)).toEqual({ status: "incomplete" });
    expect(trial.readiness).toHaveBeenCalledTimes(1);
  });
});
