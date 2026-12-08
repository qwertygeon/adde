import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as sqlite from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  answerInputSchema,
  deliveredAnswerSchema,
  trialQuestionKey,
  trialQuestionSchema,
  type TrialWorkerQuestion,
} from "../../../src/pilot/notion-orca/orca.js";
import type {
  TrialAnswerObservation,
  TrialAnswerTransport,
} from "../../../src/pilot/notion-orca/trial-answer-delivery.js";
import { openWorkflowDatabase } from "../../../src/workflow/sqlite.js";

// These are synthetic host-owned records. The controller has a separate trial database.
export function createReceiverStore(path: string) {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const db = openWorkflowDatabase(sqlite, path);
  try {
    db.exec(`
      CREATE TABLE host_thread (
        thread_id TEXT PRIMARY KEY, worker TEXT NOT NULL, latest_turn TEXT NOT NULL, phase TEXT NOT NULL
      ) STRICT;
      CREATE TABLE provider_turn (
        thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, parent_turn TEXT, role TEXT NOT NULL,
        body TEXT NOT NULL, completed INTEGER NOT NULL, PRIMARY KEY (thread_id, turn_id)
      ) STRICT;
      CREATE TABLE consumed_answer (
        delivery_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, question_turn TEXT NOT NULL,
        next_turn TEXT NOT NULL, worker TEXT NOT NULL, input TEXT NOT NULL,
        UNIQUE (thread_id, question_turn)
      ) STRICT;
    `);
  } finally {
    db.close();
  }
}

export function recordCompletedQuestion(path: string, worker: TrialWorkerQuestion) {
  const db = openWorkflowDatabase(sqlite, path);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO host_thread VALUES (?, ?, ?, 'waiting')").run(
      worker.threadId,
      JSON.stringify(worker),
      worker.turnId,
    );
    db.prepare("INSERT INTO provider_turn VALUES (?, ?, NULL, 'assistant', ?, 1)").run(
      worker.threadId,
      worker.turnId,
      JSON.stringify(worker.question),
    );
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** Walk the recorded head, including later turns. UNION terminates on a damaged cycle. */
function inCurrentHistory(
  db: sqlite.DatabaseSync,
  threadId: string,
  latest: unknown,
  turnId: string,
): boolean {
  if (typeof latest !== "string") return false;
  const chain = db
    .prepare(
      `
    WITH RECURSIVE history(turn_id, parent_turn) AS (
      SELECT turn_id, parent_turn FROM provider_turn WHERE thread_id=? AND turn_id=?
      UNION
      SELECT parent.turn_id, parent.parent_turn FROM provider_turn AS parent
        JOIN history ON parent.turn_id=history.parent_turn WHERE parent.thread_id=?
    )
    SELECT EXISTS(SELECT 1 FROM history WHERE turn_id=?) AS includes_turn,
           EXISTS(SELECT 1 FROM history WHERE parent_turn IS NULL) AS reaches_root
  `,
    )
    .get(threadId, latest, threadId, turnId);
  return chain?.includes_turn === 1 && chain.reaches_root === 1;
}

function observeThread(
  db: sqlite.DatabaseSync,
  threadId: string,
): TrialAnswerObservation | undefined {
  const head = db.prepare("SELECT * FROM host_thread WHERE thread_id=?").get(threadId);
  if (!head) return;
  const worker = trialQuestionSchema.parse(JSON.parse(String(head.worker)));
  if (worker.threadId !== threadId || worker.binding.dispatchKey !== worker.receipt.dispatchKey)
    return;
  const question = db
    .prepare("SELECT role, body, completed FROM provider_turn WHERE thread_id=? AND turn_id=?")
    .get(threadId, worker.turnId);
  if (
    question?.role !== "assistant" ||
    question.completed !== 1 ||
    JSON.parse(String(question.body)) !== worker.question
  )
    return;
  const children = db
    .prepare("SELECT * FROM provider_turn WHERE thread_id=? AND parent_turn=? LIMIT 2")
    .all(threadId, worker.turnId);
  const receipt = db
    .prepare("SELECT * FROM consumed_answer WHERE thread_id=? AND question_turn=?")
    .get(threadId, worker.turnId);
  if (
    children.length === 0 &&
    !receipt &&
    head.phase === "waiting" &&
    head.latest_turn === worker.turnId &&
    inCurrentHistory(db, threadId, head.latest_turn, worker.turnId)
  )
    return { worker, nextTurn: null };
  const child = children[0];
  if (children.length !== 1 || !child || !receipt || head.latest_turn === worker.turnId) return;
  const proof = deliveredAnswerSchema.safeParse({
    worker,
    nextTurn: {
      role: child.role,
      turnId: child.turn_id,
      parentTurnId: child.parent_turn,
      input: JSON.parse(String(child.body)),
    },
  });
  if (
    proof.success &&
    receipt.next_turn === child.turn_id &&
    receipt.delivery_id === proof.data.nextTurn.input.deliveryId &&
    inCurrentHistory(db, threadId, head.latest_turn, proof.data.nextTurn.turnId) &&
    isDeepStrictEqual(JSON.parse(String(receipt.worker)), worker) &&
    isDeepStrictEqual(JSON.parse(String(receipt.input)), proof.data.nextTurn.input)
  )
    return proof.data;
}

interface CommitHooks {
  afterReceiptStaged?: () => Promise<void> | void;
  beforeCommit?: () => Promise<void> | void;
  afterCommit?: () => Promise<void> | void;
}

/** Model one receiver that owns both admission and creation of the next user turn. */
export function receiverAt(path: string, hooks: CommitHooks = {}): TrialAnswerTransport {
  return {
    async observe(expected) {
      try {
        const db = openWorkflowDatabase(sqlite, path, { readOnly: true });
        try {
          db.exec("BEGIN");
          return observeThread(db, expected.threadId);
        } finally {
          db.close();
        }
      } catch {
        return undefined;
      }
    },
    async sendIfWaiting(expected, rawInput) {
      const input = answerInputSchema.parse(rawInput);
      if (input.questionKey !== trialQuestionKey(expected.binding)) throw Error("Wrong question");
      // A short lock timeout lets a second connection contend while the first test writer is paused.
      const db = openWorkflowDatabase(sqlite, path, { timeoutMs: 5 });
      try {
        db.exec("BEGIN IMMEDIATE");
        const state = observeThread(db, expected.threadId);
        if (!state || !isDeepStrictEqual(state.worker, expected))
          throw Error("Receiver target changed");
        if (state.nextTurn) {
          if (!isDeepStrictEqual(state.nextTurn.input, input))
            throw Error("Question already answered");
          return;
        }
        const turnId = randomUUID();
        const { threadId, turnId: questionTurn } = state.worker;
        db.prepare("INSERT INTO consumed_answer VALUES (?, ?, ?, ?, ?, ?)").run(
          input.deliveryId,
          threadId,
          questionTurn,
          turnId,
          JSON.stringify(state.worker),
          JSON.stringify(input),
        );
        await hooks.afterReceiptStaged?.();
        db.prepare("INSERT INTO provider_turn VALUES (?, ?, ?, 'user', ?, 0)").run(
          threadId,
          turnId,
          questionTurn,
          JSON.stringify(input),
        );
        const changed = db
          .prepare(
            "UPDATE host_thread SET latest_turn=?,phase='running' WHERE thread_id=? AND latest_turn=? AND phase='waiting'",
          )
          .run(turnId, threadId, questionTurn);
        if (changed.changes !== 1) throw Error("Question no longer last");
        await hooks.beforeCommit?.();
        db.exec("COMMIT");
        await hooks.afterCommit?.();
      } finally {
        // Closing the only writer before COMMIT discards its receipt, input and head change together.
        db.close();
      }
    },
  };
}
