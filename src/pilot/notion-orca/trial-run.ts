import {
  inspectScope,
  advanceScopeAnswer,
  storedScopeReport,
  type ScopeInspection,
  type TrialScopeConnection,
} from "./trial-scope-controller.js";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { newPilotId } from "./ids.js";
import { openWorkflowDatabase } from "../../workflow/sqlite.js";
import { compareExample, renderComparison, type ExampleWorkspace } from "./comparison.js";
import {
  receiptSchema,
  reportSchema,
  followUpReportSchema,
  trialQuestionSchema,
  TrialWorkerConflict,
  type TrialWorkerQuestion,
  type AttemptBinding,
  type OrcaReceipt,
  type WorkerReport,
  type TrialDeliveredAnswer,
  type TrialFollowUpReport,
} from "./orca.js";
import { notionId } from "./read-response.js";
import { createNotionReadClient, type NotionReadConfig } from "./read.js";
import {
  advanceTrialAnswer,
  initializeTrialAnswers,
  verifiedTrialDelivery,
  type TrialAnswerOptions,
  type AnswerStatus,
} from "./trial-answer-delivery.js";
import {
  openQuestionSchema,
  trialQuestionKey,
  publishNotionTrialResult,
  reconcileNotionTrialQuestion,
  recoverNotionTrialPublication,
  type NotionTrialPublication,
  type NotionTrialPublicationResult,
  type TrialQuestionPublicationResult,
  type TrialQuestionTarget,
} from "./trial-publish.js";
import {
  readNotionTrialReadiness,
  isConfirmationWait,
  publicTrialHold,
  type TrialHold,
  type NotionTrialBinding,
  type NotionTrialReadiness,
} from "./trial-readiness.js";
import { TrialDispatchError, type DispatchObservation } from "./trial-dispatch-outcome.js";

type Ready = Extract<NotionTrialReadiness, { status: "ready" }>;
type PublicationResult = NotionTrialPublicationResult;

type Held = Extract<PublicationResult, { status: "held" }>["reason"];
type PublishPending = Extract<PublicationResult, { status: "publication-pending" }>["reason"];

/** Safe to display. Details, including the initial publication outcome, stay in the trial store. */
export type NotionTrialRunResult =
  | AnswerStatus
  | TrialQuestionPublicationResult
  | {
      status: "dispatch-uncertain";
      stage: TrialDispatchError["phase"];
      reason: DispatchObservation["outcome"];
      code: DispatchObservation["code"];
      detail?: NonNullable<DispatchObservation["detail"]>;
      recovery?: "inspect-request" | "inspect-worker";
    }
  | {
      status:
        | "report-pending"
        | "dispatch-uncertain"
        | "before-dispatch-verified"
        | "preflight-unavailable"
        | "published"
        | "question-expired"
        | "answer-read-incomplete";
    }
  | {
      status: "confirmation-pending";
      reason?: "confirmation-text-mismatch";
      mismatchCount?: number;
    }
  | TrialHold<Held | "workspace-invalid" | "report-invalid">
  | { status: "publication-pending"; reason: PublishPending };

export interface NotionTrialRunOptions extends TrialAnswerOptions {
  scope?: TrialScopeConnection;
  config: NotionReadConfig;
  binding: NotionTrialBinding;
  workspace: ExampleWorkspace;
  /** The canonical absolute path to the trial database in an existing 0700 project directory. */
  storePath: string;
  start: (attempt: AttemptBinding, readiness: Ready) => Promise<OrcaReceipt>;
  read: (
    attempt: AttemptBinding,
    receipt: OrcaReceipt,
  ) => Promise<WorkerReport | TrialWorkerQuestion | undefined>;
  /** Observe an existing reservation whose original start receipt was lost. */
  lookup?: (attempt: AttemptBinding, readiness: Ready) => Promise<OrcaReceipt | undefined>;
  /** Inspect or recover only the already confirmed, unassigned original attempt. */
  preparationRecovery?: "resume" | ((attempt: AttemptBinding, readiness: Ready) => Promise<void>);
  http?: typeof fetch;
  readiness?: typeof readNotionTrialReadiness;
  publish?: typeof publishNotionTrialResult;
  recover?: typeof recoverNotionTrialPublication;
  reconcileQuestion?: typeof reconcileNotionTrialQuestion;
  readFollowUp?: (delivery: TrialDeliveredAnswer) => Promise<TrialFollowUpReport | undefined>;
}

const notionIdSchema = z
  .string()
  .transform((value) => notionId(value))
  .pipe(z.string());
const bindingSchema = z.object({
  pageId: notionIdSchema,
  submissionId: notionIdSchema,
  authorizedUserId: notionIdSchema,
  confirmationNotBefore: z.string(),
  instruction: z.object({ goal: z.string(), constraints: z.string(), completion: z.string() }),
  answerConfirmation: z.literal("direct-comment").optional(),
});
const workspaceSchema = z.object({ id: z.string().min(1), guide: z.string(), help: z.string() });
const readySchema = z.object({
  status: z.literal("ready"),
  resultBlockId: notionIdSchema,
  confirmationCommentId: notionIdSchema,
  questionBlockId: notionIdSchema.optional(),
});
const questionRowSchema = z.object({
  record: z.string(),
  block_id: z.string().nullable(),
  patch_reserved: z.union([z.literal(0), z.literal(1)]),
  observed: z.union([z.literal(0), z.literal(1)]),
});
const rowSchema = z.object({
  snapshot: z.string(),
  attempt: z.string(),
  readiness: z.string().nullable(),
  receipt: z.string().nullable(),
  publication: z.string().nullable(),
  completed_publication: z.string().nullable(),
});

function newAttempt(): AttemptBinding {
  return {
    projectId: newPilotId("project"),
    workId: newPilotId("work"),
    taskId: newPilotId("task"),
    sessionId: newPilotId("session"),
    attemptId: newPilotId("attempt"),
    dispatchKey: newPilotId("dispatch"),
    instructionVersion: 1,
  };
}

export function checkStorePath(path: string, create = true): boolean {
  const parent = dirname(path);
  const directory = lstatSync(parent);
  const uid = process.getuid?.();
  if (
    !isAbsolute(path) ||
    realpathSync(parent) !== parent ||
    !directory.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o7777) !== 0o700
  ) {
    throw new Error("Invalid trial store directory");
  }

  let fd;
  try {
    fd = create
      ? openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)
      : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return false;
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  const safeFile = (file: Stats) =>
    file.isFile() && file.uid === uid && file.nlink === 1 && (file.mode & 0o7777) === 0o600;
  try {
    if (!safeFile(fstatSync(fd))) throw new Error("Invalid trial store file");
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false });
      if (sidecar && !safeFile(sidecar)) throw new Error("Invalid trial store sidecar");
    }
  } finally {
    closeSync(fd);
  }
  return true;
}

function initializeStore(db: DatabaseSync): void {
  db.exec(`
    PRAGMA synchronous = EXTRA;
    CREATE TABLE IF NOT EXISTS notion_trial (
      trial INTEGER PRIMARY KEY CHECK (trial = 1),
      snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),
      attempt TEXT NOT NULL CHECK (json_valid(attempt)),
      readiness TEXT CHECK (json_valid(readiness)),
      receipt TEXT CHECK (receipt IS NULL OR (json_valid(receipt) AND readiness IS NOT NULL)),
      publication TEXT CHECK (publication IS NULL OR (json_valid(publication) AND receipt IS NOT NULL)),
      initial_publication TEXT CHECK (initial_publication IS NULL OR (json_valid(initial_publication) AND publication IS NOT NULL)),
      completed_publication TEXT CHECK (completed_publication IS NULL OR (json_valid(completed_publication) AND publication IS NOT NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS notion_trial_question (
      trial INTEGER PRIMARY KEY CHECK (trial = 1) REFERENCES notion_trial(trial),
      record TEXT NOT NULL CHECK (json_valid(record)),
      block_id TEXT,
      patch_reserved INTEGER NOT NULL DEFAULT 0 CHECK (patch_reserved IN (0, 1) AND (patch_reserved = 0 OR block_id IS NOT NULL)),
      observed INTEGER NOT NULL DEFAULT 0 CHECK (observed IN (0, 1) AND observed <= patch_reserved)
    ) STRICT;
  `);
  initializeTrialAnswers(db);
}

function acceptedReport(
  input: unknown,
  attempt: AttemptBinding,
  receipt: OrcaReceipt,
  expected: ReturnType<typeof compareExample>,
  delivery?: TrialDeliveredAnswer,
): WorkerReport | TrialFollowUpReport | undefined {
  if (
    input &&
    typeof input === "object" &&
    ("scopeCall" in input || (!delivery && "followUp" in input))
  )
    return;
  const parsed = delivery ? followUpReportSchema.safeParse(input) : reportSchema.safeParse(input);
  if (
    parsed.success &&
    isDeepStrictEqual(parsed.data.binding, attempt) &&
    isDeepStrictEqual(parsed.data.receipt, receipt) &&
    (!delivery ||
      ("followUp" in parsed.data &&
        isDeepStrictEqual(parsed.data.followUp, {
          delivery,
          scope: delivery.nextTurn.input.text,
        }))) &&
    isDeepStrictEqual(parsed.data.evidence, expected)
  ) {
    return parsed.data;
  }
}

function publicationStatus(result: PublicationResult): NotionTrialRunResult {
  if (result.status === "held") return publicTrialHold(result);
  if (result.status === "publication-pending")
    return { status: "publication-pending", reason: result.reason };
  return { status: result.status };
}

function readQuestionRow(db: DatabaseSync) {
  const row = db
    .prepare(
      "SELECT record, block_id, patch_reserved, observed FROM notion_trial_question WHERE trial = 1",
    )
    .get();
  return row && questionRowSchema.parse(row);
}

type PublicationPins = Omit<NotionTrialPublication, "acceptedReport" | "confirmedAnswer">;

function followUpAuthority(
  db: DatabaseSync,
  pins: PublicationPins,
  ready: Ready,
  row: z.infer<typeof questionRowSchema>,
) {
  const question = openQuestionSchema.safeParse(JSON.parse(row.record));
  if (
    !question.success ||
    !row.block_id ||
    notionId(row.block_id) !== row.block_id ||
    row.observed !== 1 ||
    row.patch_reserved !== 1 ||
    (ready.questionBlockId && ready.questionBlockId !== row.block_id) ||
    question.data.key !== trialQuestionKey(pins.attempt) ||
    question.data.pageId !== pins.binding.pageId ||
    !isDeepStrictEqual(question.data.worker.binding, pins.attempt) ||
    !isDeepStrictEqual(question.data.worker.receipt, pins.receipt)
  )
    return;
  const verified = verifiedTrialDelivery(db, {
    ...pins,
    question: question.data,
    questionBlockId: row.block_id,
  });
  if (verified) return { ...verified, questionRecord: row.record, questionBlockId: row.block_id };
}

function matchesCompletedResult(raw: string, ready: Ready): boolean {
  const completed = JSON.parse(raw);
  return completed?.status === "published" && completed.resultBlockId === ready.resultBlockId;
}

interface QuestionContext {
  scope?: {
    stillOpen: () => Promise<boolean>;
    answer: (target: TrialQuestionTarget) => Promise<NotionTrialRunResult>;
  };
  config: NotionReadConfig;
  binding: NotionTrialBinding;
  ready: Ready;
  attempt: AttemptBinding;
  receipt: OrcaReceipt;
  readiness: typeof readNotionTrialReadiness;
  reconcileQuestion: typeof reconcileNotionTrialQuestion;
  answers: TrialAnswerOptions;
  http: typeof fetch | undefined;
}

async function resumeTrialQuestion(
  db: DatabaseSync,
  row: z.infer<typeof questionRowSchema>,
  {
    config,
    binding,
    ready,
    attempt,
    receipt,
    readiness,
    reconcileQuestion,
    scope,
    answers,
    http,
  }: QuestionContext,
): Promise<NotionTrialRunResult> {
  const { record } = row;
  const parsed = openQuestionSchema.safeParse(JSON.parse(record));
  if (!parsed.success) return { status: "held", reason: "invalid-publication" };
  const question = parsed.data;
  if (
    question.key !== trialQuestionKey(attempt) ||
    binding.pageId !== question.pageId ||
    !isDeepStrictEqual(question.worker.binding, attempt) ||
    !isDeepStrictEqual(question.worker.receipt, receipt)
  )
    return { status: "held", reason: "binding-mismatch" };

  let blockId = row.block_id;
  if (blockId === null) {
    // A historical dispatch may have pinned only the result. Bind its question slot once on the original confirmation.
    const current = await readiness(config, structuredClone(binding), http);
    if (current.status !== "ready") return current;
    if (current.confirmationCommentId !== ready.confirmationCommentId)
      return { status: "held", reason: "confirmation-required" };
    if (!current.questionBlockId || current.resultBlockId !== ready.resultBlockId)
      return { status: "held", reason: "unavailable-question-block" };
    db.prepare(
      "UPDATE notion_trial_question SET block_id = ? WHERE trial = 1 AND record = ? AND block_id IS NULL",
    ).run(current.questionBlockId, record);
    blockId = readQuestionRow(db)?.block_id ?? null;
    if (blockId !== current.questionBlockId)
      return { status: "held", reason: "unavailable-question-block" };
  }
  if (
    !blockId ||
    notionId(blockId) !== blockId ||
    (ready.questionBlockId && ready.questionBlockId !== blockId)
  )
    return { status: "held", reason: "unavailable-question-block" };

  const questionBlockId = blockId;
  let claimedHere = false;
  const reserve = () => {
    claimedHere =
      db
        .prepare(
          `UPDATE notion_trial_question SET patch_reserved = 1
    WHERE trial = 1 AND record = ? AND block_id = ? AND patch_reserved = 0`,
        )
        .run(record, questionBlockId).changes === 1;
    return claimedHere;
  };
  const target = {
    inboxId: config.inboxId,
    workSourceId: config.workId,
    binding,
    attempt,
    receipt,
    question,
    resultBlockId: ready.resultBlockId,
    confirmationCommentId: ready.confirmationCommentId,
    questionBlockId,
  };
  if (row.observed === 1 && scope) return scope.answer(target);
  if (row.observed === 1) {
    const saved = db.prepare("SELECT send_reserved FROM notion_trial_answer WHERE trial = 1").get();
    if (saved && (saved.send_reserved === 1 || !answers.answerTransport))
      return advanceTrialAnswer(db, config, target, record, answers, http);
  }
  let result = await reconcileQuestion(
    config,
    target,
    row.patch_reserved === 0
      ? scope
        ? async () => (await scope.stillOpen()) && reserve()
        : reserve
      : undefined,
    http,
  );
  // A concurrent sender may have written between this invocation's SQLite and paragraph reads.
  if (
    !claimedHere &&
    row.patch_reserved === 0 &&
    result.status === "held" &&
    result.reason === "question-conflict"
  ) {
    const latest = readQuestionRow(db);
    if (
      latest?.record === record &&
      latest.block_id === questionBlockId &&
      latest.patch_reserved === 1
    )
      result = await reconcileQuestion(config, target, undefined, http);
  }
  if (result.status === "question-open" && row.observed === 0) {
    const observed = db
      .prepare(
        `UPDATE notion_trial_question SET observed = 1
      WHERE trial = 1 AND record = ? AND block_id = ? AND patch_reserved = 1`,
      )
      .run(record, questionBlockId);
    if (observed.changes !== 1) return { status: "held", reason: "invalid-publication" };
  }
  if (result.status === "question-open" && row.observed === 1)
    return advanceTrialAnswer(db, config, target, record, answers, http);
  return result;
}

async function advanceTrial(
  db: DatabaseSync,
  {
    config: inputConfig,
    binding: inputBinding,
    workspace: inputWorkspace,
    start,
    read,
    lookup,
    preparationRecovery,
    http,
    readiness = readNotionTrialReadiness,
    publish = publishNotionTrialResult,
    recover = recoverNotionTrialPublication,
    reconcileQuestion = reconcileNotionTrialQuestion,
    readAnswer,
    answerTransport,
    observeReservedAnswer,
    readFollowUp,
    scope,
  }: NotionTrialRunOptions,
): Promise<NotionTrialRunResult> {
  const binding = bindingSchema.parse(inputBinding);
  const workspace = workspaceSchema.parse(inputWorkspace);
  const { inboxId, workId } = createNotionReadClient(inputConfig, http);
  const config = { inboxId, workId, token: inputConfig.token };
  const { pageId, submissionId } = binding;
  if (submissionId === pageId) return { status: "held", reason: "binding-mismatch" };
  const settings = {
    inboxId,
    workId,
    binding,
    workspace,
    ...(scope ? { scopeTool: true } : {}),
  };
  const snapshot = JSON.stringify(settings);
  if (!preparationRecovery)
    db.prepare(
      `
    INSERT INTO notion_trial (trial, snapshot, attempt)
    VALUES (1, ?, ?) ON CONFLICT (trial) DO NOTHING
  `,
    ).run(snapshot, JSON.stringify(newAttempt()));
  const savedRow = db
    .prepare(
      `
    SELECT snapshot, attempt, readiness, receipt, publication, completed_publication
    FROM notion_trial WHERE trial = 1
  `,
    )
    .get();
  if (
    preparationRecovery &&
    (!savedRow ||
      savedRow.readiness === null ||
      savedRow.receipt !== null ||
      savedRow.publication !== null ||
      savedRow.completed_publication !== null)
  )
    return { status: "preflight-unavailable" };
  const row = rowSchema.parse(savedRow);
  if (row.snapshot !== snapshot) {
    if (preparationRecovery) return { status: "held", reason: "binding-mismatch" };
    const priorBinding = { ...binding };
    delete priorBinding.answerConfirmation;
    const prior = JSON.stringify({ ...settings, binding: priorBinding });
    if (binding.answerConfirmation !== "direct-comment" || row.snapshot !== prior)
      return { status: "held", reason: "binding-mismatch" };
    // A stricter answer check may be installed only before this same attempt owns any dispatch or question.
    const upgraded = db
      .prepare(
        `UPDATE notion_trial SET snapshot=? WHERE trial=1 AND snapshot=? AND attempt=?
      AND readiness IS NULL AND receipt IS NULL AND publication IS NULL AND completed_publication IS NULL
      AND NOT EXISTS(SELECT 1 FROM notion_trial_question WHERE trial=1)
      AND NOT EXISTS(SELECT 1 FROM notion_trial_answer WHERE trial=1)`,
      )
      .run(snapshot, prior, row.attempt);
    if (upgraded.changes !== 1) return { status: "held", reason: "binding-mismatch" };
    row.snapshot = snapshot;
  }
  const questionRow = readQuestionRow(db);
  if ((questionRow || row.publication !== null) && (row.readiness === null || row.receipt === null))
    return { status: "held", reason: "invalid-publication" };
  if (row.completed_publication !== null && row.publication === null)
    return { status: "held", reason: "invalid-publication" };

  const expected = compareExample(workspace);
  if (!expected) return { status: "held", reason: "workspace-invalid" };
  const attempt = reportSchema.shape.binding.parse(JSON.parse(row.attempt));

  let ready: Ready;
  if (row.readiness === null) {
    const result = await readiness({ ...config }, structuredClone(binding), http);
    if (scope && isConfirmationWait(result))
      return result.reason === "confirmation-required"
        ? { status: "confirmation-pending" }
        : { ...publicTrialHold(result), status: "confirmation-pending", reason: result.reason };
    if (result.status === "held") return publicTrialHold(result);
    if (result.status !== "ready") return { status: "incomplete" };
    ready = readySchema.parse(result);
    if (scope && !ready.questionBlockId)
      return { status: "held", reason: "unavailable-question-block" };
    // This commit reserves the only dispatch, even if start loses its reply or the process stops.
    const claim = db
      .prepare(
        "UPDATE notion_trial SET readiness = ? WHERE trial = 1 AND readiness IS NULL AND snapshot=? AND attempt=?",
      )
      .run(JSON.stringify(ready), snapshot, row.attempt);
    if (claim.changes !== 1) return { status: "dispatch-uncertain" };
  } else {
    ready = readySchema.parse(JSON.parse(row.readiness));
  }
  if (typeof preparationRecovery === "function") {
    try {
      await preparationRecovery({ ...attempt }, { ...ready });
      return { status: "before-dispatch-verified" };
    } catch {
      return { status: "preflight-unavailable" };
    }
  }

  let receipt: OrcaReceipt;
  if (row.receipt === null) {
    try {
      const received =
        row.readiness === null
          ? await start({ ...attempt }, { ...ready })
          : await lookup?.({ ...attempt }, { ...ready });
      const checked = receiptSchema.safeParse(received);
      if (!checked.success || checked.data.dispatchKey !== attempt.dispatchKey)
        return { status: "dispatch-uncertain" };
      receipt = checked.data;
    } catch (error) {
      if (error instanceof TrialDispatchError) {
        const { outcome, code, detail, requestId, dispatchId } = error.observation;
        return {
          status: "dispatch-uncertain",
          stage: error.phase,
          reason: outcome,
          code,
          ...(detail && { detail }),
          ...(requestId
            ? { recovery: "inspect-request" as const }
            : dispatchId
              ? { recovery: "inspect-worker" as const }
              : {}),
        };
      }
      return { status: "dispatch-uncertain" };
    }
    const saved = db
      .prepare("UPDATE notion_trial SET receipt = ? WHERE trial = 1 AND receipt IS NULL")
      .run(JSON.stringify(receipt));
    if (saved.changes !== 1) {
      const persisted = db.prepare("SELECT receipt FROM notion_trial WHERE trial = 1").get();
      if (persisted?.receipt !== JSON.stringify(receipt))
        return { status: "held", reason: "binding-mismatch" };
    }
  } else {
    receipt = receiptSchema.parse(JSON.parse(row.receipt));
    if (receipt.dispatchKey !== attempt.dispatchKey)
      return { status: "held", reason: "binding-mismatch" };
  }

  let scopeRead: ScopeInspection | undefined;
  if (scope && row.publication === null) {
    try {
      scopeRead = await inspectScope(db, scope, attempt, receipt);
    } catch (e) {
      return e instanceof TrialWorkerConflict
        ? { status: "held", reason: "report-invalid" }
        : { status: "report-pending" };
    }
    if (!scopeRead) return { status: "report-pending" };
    if (scopeRead.state.state === "expired" && (!questionRow || questionRow.patch_reserved === 0))
      return { status: "question-expired" };
    if (!questionRow && (scopeRead.state.state !== "open" || !scopeRead.originalConnectionId()))
      return { status: "report-pending" };
  }
  const snapshotRead = scopeRead;
  const questionContext: QuestionContext = {
    ...(snapshotRead
      ? {
          scope: {
            stillOpen: snapshotRead.stillOpen,
            answer: (target: TrialQuestionTarget) =>
              advanceScopeAnswer(db, config, target, workspace, snapshotRead, http ?? fetch),
          },
        }
      : {}),
    config,
    binding,
    ready,
    attempt,
    receipt,
    readiness,
    reconcileQuestion,
    answers: { readAnswer, answerTransport, observeReservedAnswer },
    http,
  };
  const pins: PublicationPins = {
    inboxId,
    workSourceId: workId,
    binding,
    resultBlockId: ready.resultBlockId,
    confirmationCommentId: ready.confirmationCommentId,
    attempt,
    receipt,
  };
  const stored =
    row.publication === null ? undefined : (JSON.parse(row.publication) as NotionTrialPublication);
  const initial = row.publication === null;
  let authority: ReturnType<typeof followUpAuthority>;
  let tool: ReturnType<typeof storedScopeReport>;
  if (scope && questionRow) {
    if (initial) {
      const status = await resumeTrialQuestion(db, questionRow, questionContext);
      if (status.status !== "answer-delivered" || !scopeRead?.state.final) return status;
    }
    const target = scopeTarget(pins, questionRow);
    if (target) tool = storedScopeReport(db, target, workspace);
    if (!tool) return { status: "held", reason: "invalid-publication" };
  } else if (questionRow) {
    authority = followUpAuthority(db, pins, ready, questionRow);
    if (!authority && initial) {
      const status = await resumeTrialQuestion(db, questionRow, questionContext);
      if (status.status !== "answer-delivered") return status;
      authority = followUpAuthority(db, pins, ready, questionRow);
    }
    if (!authority) return { status: "held", reason: "invalid-publication" };
  }

  const toolReport = tool?.report;
  let candidate: unknown = stored?.acceptedReport;
  if (initial) {
    try {
      if (authority) {
        if (!readFollowUp) return { status: "answer-delivered" };
        candidate = await readFollowUp(structuredClone(authority.delivery));
      } else if (scope) {
        candidate = toolReport ?? scopeRead?.state.worker;
      } else {
        candidate = await read({ ...attempt }, { ...receipt });
      }
    } catch (error) {
      if (error instanceof TrialWorkerConflict) return { status: "held", reason: "report-invalid" };
      return { status: "report-pending" };
    }
    if (candidate === undefined) return { status: "report-pending" };
    if (
      !questionRow &&
      candidate !== null &&
      typeof candidate === "object" &&
      "kind" in candidate
    ) {
      const question = trialQuestionSchema.safeParse(candidate);
      if (
        !question.success ||
        !isDeepStrictEqual(question.data.binding, attempt) ||
        !isDeepStrictEqual(question.data.receipt, receipt)
      )
        return { status: "held", reason: "report-invalid" };
      const record = JSON.stringify({
        key: trialQuestionKey(attempt),
        version: 1,
        pageId,
        worker: question.data,
      });
      db.prepare(
        `INSERT INTO notion_trial_question (trial, record, block_id)
          SELECT trial, ?, ? FROM notion_trial
          WHERE trial = 1 AND publication IS NULL AND snapshot = ? AND attempt = ? AND receipt = ?
          ON CONFLICT (trial) DO NOTHING`,
      ).run(
        record,
        ready.questionBlockId ?? null,
        row.snapshot,
        row.attempt,
        row.receipt ?? JSON.stringify(receipt),
      );
      const saved = readQuestionRow(db);
      if (saved?.record !== record) return { status: "held", reason: "binding-mismatch" };
      return resumeTrialQuestion(db, saved, questionContext);
    }
  }
  const report =
    toolReport ?? acceptedReport(candidate, attempt, receipt, expected, authority?.delivery);
  if (!report)
    return { status: "held", reason: initial ? "report-invalid" : "invalid-publication" };
  const answer = tool?.answer ?? authority?.answer;
  const publication: NotionTrialPublication = {
    ...pins,
    acceptedReport: report,
    ...(answer?.confirmation && { confirmedAnswer: answer }),
  };
  if (initial) {
    // A crash from this point leaves the next invocation with an observation-only path.
    const serialized = JSON.stringify(publication);
    const claim = toolReport
      ? db
          .prepare(
            `UPDATE notion_trial SET publication=? WHERE trial=1 AND publication IS NULL AND snapshot=? AND attempt=? AND receipt=?
      AND EXISTS(SELECT 1 FROM notion_trial_question WHERE trial=1 AND observed=1 AND record=?)
      AND EXISTS(SELECT 1 FROM pilot_open_scope WHERE question_key=? AND answered=1 AND result IS NOT NULL)`,
          )
          .run(
            serialized,
            row.snapshot,
            row.attempt,
            row.receipt,
            questionRow!.record,
            trialQuestionKey(attempt),
          )
      : authority
        ? db
            .prepare(
              `
              UPDATE notion_trial SET publication = ? WHERE trial = 1 AND publication IS NULL
                AND snapshot = ? AND attempt = ? AND readiness = ? AND receipt = ?
                AND EXISTS (SELECT 1 FROM notion_trial_question q JOIN notion_trial_answer a USING (trial)
                  WHERE q.trial = 1 AND q.observed = 1 AND q.record = ? AND q.block_id = ?
                  AND a.send_reserved = 1 AND a.record = ? AND a.observed = ?)`,
            )
            .run(
              serialized,
              row.snapshot,
              row.attempt,
              row.readiness,
              row.receipt,
              authority.questionRecord,
              authority.questionBlockId,
              authority.answerRecord,
              authority.observation,
            )
        : db
            .prepare(
              `
              UPDATE notion_trial SET publication = ? WHERE trial = 1 AND publication IS NULL
                AND NOT EXISTS (SELECT 1 FROM notion_trial_question WHERE trial = 1)`,
            )
            .run(serialized);
    if (claim.changes !== 1) {
      if (
        readQuestionRow(db) &&
        db.prepare("SELECT publication FROM notion_trial WHERE trial = 1").get()?.publication !==
          serialized
      )
        return { status: "held", reason: "binding-mismatch" };
      return { status: "publication-pending", reason: "lookup-incomplete" };
    }
  } else if (!isDeepStrictEqual(stored, publication)) {
    return { status: "held", reason: "invalid-publication" };
  }
  if (row.completed_publication !== null) {
    if (!matchesCompletedResult(row.completed_publication, ready))
      return { status: "held", reason: "invalid-publication" };
    if (!publication.confirmedAnswer) return { status: "published" };
  }

  let result: PublicationResult;
  try {
    result = await (initial ? publish : recover)(config, publication, http);
  } catch {
    result = { status: "publication-pending", reason: "lookup-incomplete", patch: "uncertain" };
  }
  if (result.status === "published" && result.resultBlockId !== ready.resultBlockId) {
    result = { status: "held", reason: "invalid-publication" };
  }
  if (row.completed_publication !== null) return publicationStatus(result);
  const completed = result.status === "published" ? JSON.stringify(result) : null;
  if (initial) {
    db.prepare(
      `
      UPDATE notion_trial SET initial_publication = ?,
        completed_publication = COALESCE(completed_publication, ?)
      WHERE trial = 1 AND initial_publication IS NULL
    `,
    ).run(JSON.stringify(result), completed);
  } else if (completed !== null) {
    db.prepare(
      `
      UPDATE notion_trial SET completed_publication = COALESCE(completed_publication, ?)
      WHERE trial = 1
    `,
    ).run(completed);
  }
  return publicationStatus(result);
}

function scopeTarget(
  pins: PublicationPins,
  row: NonNullable<ReturnType<typeof readQuestionRow>>,
): TrialQuestionTarget | undefined {
  const question = openQuestionSchema.parse(JSON.parse(row.record));
  if (
    row.observed !== 1 ||
    !row.block_id ||
    question.pageId !== pins.binding.pageId ||
    question.key !== trialQuestionKey(pins.attempt) ||
    !isDeepStrictEqual(question.worker.binding, pins.attempt) ||
    !isDeepStrictEqual(question.worker.receipt, pins.receipt)
  )
    return;
  return { ...pins, question, questionBlockId: row.block_id };
}

/** Read the verified publication after its disposable checkout and input files are gone. */
export async function readPublishedTrialRecord(
  storePath: string,
  config: NotionReadConfig,
  inputBinding: NotionTrialBinding,
) {
  if (!checkStorePath(storePath, false)) return;
  const db = openWorkflowDatabase(await import("node:sqlite"), storePath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notion_trial'").get())
      return;
    const raw = db.prepare("SELECT * FROM notion_trial WHERE trial = 1").get();
    if (!raw) return;
    const row = rowSchema.parse(raw);
    if (row.completed_publication === null) return;
    const { inboxId, workId } = createNotionReadClient(config);
    const binding = bindingSchema.parse(inputBinding);
    const snapshot = JSON.parse(row.snapshot);
    const workspace = workspaceSchema.parse(snapshot.workspace);
    const scope = snapshot.scopeTool === true;
    if (
      !isDeepStrictEqual(snapshot, {
        inboxId,
        workId,
        binding,
        workspace,
        ...(scope ? { scopeTool: true } : {}),
      })
    )
      throw Error("Published submission does not match.");
    if (!row.readiness || !row.receipt || !row.publication) throw Error("Incomplete publication.");
    const ready = readySchema.parse(JSON.parse(row.readiness));
    const attempt = reportSchema.shape.binding.parse(JSON.parse(row.attempt));
    const receipt = receiptSchema.parse(JSON.parse(row.receipt));
    const publication = JSON.parse(row.publication);
    const pins = {
      inboxId,
      workSourceId: workId,
      binding,
      resultBlockId: ready.resultBlockId,
      confirmationCommentId: ready.confirmationCommentId,
      attempt,
      receipt,
    };
    // Older completed trials predate the question and answer tables.
    const question = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='notion_trial_question'")
      .get()
      ? readQuestionRow(db)
      : undefined;
    const target = scope && question ? scopeTarget(pins, question) : undefined;
    const tool = target ? storedScopeReport(db, target, workspace) : undefined;
    const toolReport = tool?.report;
    const authority = !scope && question ? followUpAuthority(db, pins, ready, question) : undefined;
    const report =
      toolReport ??
      acceptedReport(
        publication?.acceptedReport,
        attempt,
        receipt,
        compareExample(workspace),
        authority?.delivery,
      );
    const answer = tool?.answer ?? authority?.answer;
    const verifiedPublication = {
      ...pins,
      acceptedReport: report,
      ...(answer?.confirmation && { confirmedAnswer: answer }),
    };
    if (
      receipt.dispatchKey !== attempt.dispatchKey ||
      (scope && !toolReport) ||
      (question && !authority && !toolReport) ||
      !report ||
      !isDeepStrictEqual(publication, verifiedPublication) ||
      !matchesCompletedResult(row.completed_publication, ready)
    )
      throw Error("Invalid publication receipt.");
    const comparison = renderComparison(report.evidence, attempt.instructionVersion);
    const text = toolReport
      ? toolReport.scopeCall.input.text + " 검토했습니다.\n" + comparison
      : authority
        ? authority.delivery.nextTurn.input.text + " 검토했습니다.\n" + comparison
        : comparison;
    return {
      dispatchKey: attempt.dispatchKey,
      publication: { ...verifiedPublication, acceptedReport: report },
      workspace,
      text,
    };
  } finally {
    db.close();
  }
}

export async function readPublishedTrial(...args: Parameters<typeof readPublishedTrialRecord>) {
  const completed = await readPublishedTrialRecord(...args);
  if (completed) return { dispatchKey: completed.dispatchKey };
}

/** Advance one confirmed trial. Reuse its store for every invocation to observe the same attempt. */
export async function runNotionTrial(
  options: NotionTrialRunOptions,
): Promise<NotionTrialRunResult> {
  try {
    // Pin the caller's values before importing SQLite or making the first external request.
    const input = {
      ...options,
      config: structuredClone(options.config),
      binding: structuredClone(options.binding),
      workspace: structuredClone(options.workspace),
    };
    const sqlite = await import("node:sqlite");
    if (!checkStorePath(input.storePath, !input.preparationRecovery))
      return { status: "preflight-unavailable" };
    const db = openWorkflowDatabase(sqlite, input.storePath, {
      readOnly: typeof input.preparationRecovery === "function",
    });
    try {
      if (!input.preparationRecovery) initializeStore(db);
      return await advanceTrial(db, input);
    } finally {
      db.close();
    }
  } catch {
    // Errors from SQLite, Notion, or Orca may include private identifiers or input text.
    return { status: "incomplete" };
  }
}
