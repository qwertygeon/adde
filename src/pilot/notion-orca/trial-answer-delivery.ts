import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  answerInputSchema,
  answerTurnSchema,
  deliveredAnswerSchema,
  TrialWorkerConflict,
  type TrialAnswerInput,
  type TrialDeliveredAnswer,
  trialQuestionSchema,
  type TrialWorkerQuestion,
} from "./orca.js";
import { type NotionReadConfig } from "./read.js";
import { matchesTrialAnswer, readTrialAnswer, trialAnswerSchema } from "./trial-answer.js";
import type { TrialQuestionTarget } from "./trial-publish.js";

const observation = z
  .object({ worker: trialQuestionSchema, nextTurn: answerTurnSchema.nullable() })
  .strict();
export type TrialAnswerObservation = z.infer<typeof observation>;

/** The injected receiver must check the original worker and predecessor at the point of accepting input. */
export interface TrialAnswerTransport {
  /** Independently read the waiting question or its unique immediate successor. Unknown or ambiguous history yields no observation. */
  observe(worker: TrialWorkerQuestion): Promise<TrialAnswerObservation | undefined>;
  sendIfWaiting(worker: TrialWorkerQuestion, input: TrialAnswerInput): Promise<void>;
}
export interface TrialAnswerOptions {
  readAnswer?: typeof readTrialAnswer | undefined;
  answerTransport?: TrialAnswerTransport | undefined;
  /** Observe an existing send reservation. This capability cannot reserve or submit an input. */
  observeReservedAnswer?:
    | ((
        worker: TrialWorkerQuestion,
        input: TrialAnswerInput,
      ) => Promise<TrialDeliveredAnswer | undefined>)
    | undefined;
}
export type AnswerStatus =
  | {
      status:
        | "answer-not-delivered"
        | "answer-delivery-pending"
        | "answer-delivered"
        | "question-open"
        | "incomplete";
    }
  | { status: "held"; reason: "answer-conflict" };

export function initializeTrialAnswers(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS notion_trial_answer (
    trial INTEGER PRIMARY KEY CHECK (trial = 1) REFERENCES notion_trial_question(trial),
    record TEXT NOT NULL CHECK (json_valid(record)),
    send_reserved INTEGER NOT NULL DEFAULT 0 CHECK (send_reserved IN (0,1)),
    observed TEXT CHECK (observed IS NULL OR (send_reserved = 1 AND json_valid(observed)))
  ) STRICT`);
}

const savedAnswer = z
  .object({
    question: trialQuestionSchema,
    blockId: z.string(),
    requestId: z.string(),
    inboxId: z.string(),
    workSourceId: z.string(),
    answer: trialAnswerSchema,
    input: answerInputSchema,
  })
  .strict();
type SavedAnswer = z.infer<typeof savedAnswer>;

function nextTurn(proof: unknown, saved: SavedAnswer): "waiting" | "delivered" | "conflict" {
  const parsed = observation.safeParse(proof);
  if (!parsed.success || !isDeepStrictEqual(parsed.data.worker, saved.question)) return "conflict";
  const turn = parsed.data.nextTurn;
  if (!turn) return "waiting";
  return turn.parentTurnId === saved.question.turnId &&
    turn.turnId !== saved.question.turnId &&
    isDeepStrictEqual(turn.input, saved.input)
    ? "delivered"
    : "conflict";
}

function checkedSavedAnswer(record: string, target: TrialQuestionTarget): SavedAnswer | undefined {
  const parsed = savedAnswer.safeParse(JSON.parse(record));
  if (!parsed.success) return;
  const saved = parsed.data;
  if (
    saved.blockId !== target.questionBlockId ||
    saved.requestId !== target.binding.submissionId ||
    saved.inboxId !== target.inboxId ||
    saved.workSourceId !== target.workSourceId ||
    !isDeepStrictEqual(saved.question, target.question.worker) ||
    !matchesTrialAnswer(saved.answer, target) ||
    saved.input.questionKey !== saved.answer.questionKey ||
    saved.input.version !== saved.answer.version ||
    saved.input.text !== saved.answer.text
  )
    return;
  return saved;
}

/** Read-only proof used for admitting and replaying a final result, including after workspace cleanup. */
export function verifiedTrialDelivery(db: DatabaseSync, target: TrialQuestionTarget) {
  const row = db
    .prepare(
      "SELECT record, observed FROM notion_trial_answer WHERE trial = 1 AND send_reserved = 1 AND observed IS NOT NULL",
    )
    .get();
  if (!row || typeof row.record !== "string" || typeof row.observed !== "string") return;
  const saved = checkedSavedAnswer(row.record, target);
  const proof = deliveredAnswerSchema.safeParse(JSON.parse(row.observed));
  if (saved && proof.success && nextTurn(proof.data, saved) === "delivered")
    return {
      delivery: proof.data,
      answer: saved.answer,
      answerRecord: row.record,
      observation: row.observed,
    };
}

/** New sends require the currently verified question. A prior reservation allows observation alone. */
export async function advanceTrialAnswer(
  db: DatabaseSync,
  config: NotionReadConfig,
  target: TrialQuestionTarget,
  questionRecord: string,
  options: TrialAnswerOptions,
  http?: typeof fetch,
): Promise<AnswerStatus> {
  const find = db.prepare(
    "SELECT record, send_reserved, observed FROM notion_trial_answer WHERE trial = 1",
  );
  let row = find.get();
  const conflict = { status: "held", reason: "answer-conflict" } as const;
  if (!row) {
    const read = await (options.readAnswer ?? readTrialAnswer)(
      config,
      structuredClone(target),
      http,
    );
    if (read.status !== "verified")
      return { status: read.status === "waiting" ? "question-open" : "incomplete" };
    const checked = trialAnswerSchema.safeParse(read.answer);
    if (!checked.success || !matchesTrialAnswer(checked.data, target)) return conflict;
    const answer = checked.data;
    const record: SavedAnswer = {
      question: target.question.worker,
      blockId: target.questionBlockId,
      requestId: target.binding.submissionId,
      inboxId: target.inboxId,
      workSourceId: target.workSourceId,
      answer,
      input: {
        deliveryId: randomUUID(),
        questionKey: answer.questionKey,
        version: answer.version,
        text: answer.text,
      },
    };
    db.prepare(
      `INSERT INTO notion_trial_answer (trial, record)
      SELECT trial, ? FROM notion_trial_question WHERE trial = 1 AND record = ? AND block_id = ? AND observed = 1
      AND NOT EXISTS (SELECT 1 FROM notion_trial WHERE trial = 1 AND publication IS NOT NULL)
      ON CONFLICT (trial) DO NOTHING`,
    ).run(JSON.stringify(record), questionRecord, target.questionBlockId);
    row = find.get();
    if (!row) return conflict;
  }
  const record = String(row.record);
  const saved = checkedSavedAnswer(record, target);
  if (!saved) return conflict;
  if (row.observed !== null) {
    return nextTurn(JSON.parse(String(row.observed)), saved) === "delivered"
      ? { status: "answer-delivered" }
      : conflict;
  }
  let reserved = row.send_reserved === 1;
  const delivery = options.answerTransport;
  const undelivered = (): AnswerStatus => ({
    status: reserved ? "answer-delivery-pending" : "answer-not-delivered",
  });
  try {
    if (!reserved) {
      if (!delivery) return undelivered();
      const before = await delivery.observe(structuredClone(saved.question));
      if (!before) return undelivered();
      const state = nextTurn(before, saved);
      if (state === "conflict") return conflict;
      if (state === "delivered") {
        // A racing claimant may already have delivered during this read.
        const current = find.get();
        reserved = current?.record === record && current.send_reserved === 1;
        if (!reserved) return conflict;
      } else {
        const claim = db
          .prepare(
            `UPDATE notion_trial_answer SET send_reserved = 1 WHERE trial = 1 AND record = ? AND send_reserved = 0
              AND EXISTS (SELECT 1 FROM notion_trial_question WHERE trial = 1 AND record = ? AND block_id = ? AND observed = 1)
              AND NOT EXISTS (SELECT 1 FROM notion_trial WHERE trial = 1 AND publication IS NOT NULL)`,
          )
          .run(record, questionRecord, target.questionBlockId);
        const current = find.get();
        if (current?.record !== record || current.send_reserved !== 1) return conflict;
        reserved = true;
        if (claim.changes === 1) {
          try {
            await delivery.sendIfWaiting(
              structuredClone(saved.question),
              structuredClone(saved.input),
            );
          } catch {
            // An acknowledgement can be lost after the original worker accepted its next turn.
          }
        }
      }
    }
    const proof = options.observeReservedAnswer
      ? await options.observeReservedAnswer(
          structuredClone(saved.question),
          structuredClone(saved.input),
        )
      : await delivery?.observe(structuredClone(saved.question));
    if (!proof) return undelivered();
    const observed = nextTurn(proof, saved);
    if (observed === "conflict") return conflict;
    if (observed === "waiting") return undelivered();
    db.prepare(
      `UPDATE notion_trial_answer SET observed = ? WHERE trial = 1 AND record = ?
      AND send_reserved = 1 AND observed IS NULL
      AND EXISTS (SELECT 1 FROM notion_trial_question WHERE trial = 1 AND record = ?
        AND block_id = ? AND observed = 1)`,
    ).run(JSON.stringify(proof), record, questionRecord, target.questionBlockId);
    const confirmed = find.get();
    return confirmed?.record === record &&
      isDeepStrictEqual(JSON.parse(String(confirmed.observed)), proof)
      ? { status: "answer-delivered" }
      : conflict;
  } catch (error) {
    return error instanceof TrialWorkerConflict ? conflict : undelivered();
  }
}
