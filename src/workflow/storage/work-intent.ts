import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  canonicalJson,
  err,
  ok,
  type Result,
  parseEntityId,
  type CommitId,
  type ProjectId,
  type WorkId,
} from "../domain/index.js";
import { isNotionCreation } from "./event-codec.js";
import type { EventLogAnchor } from "./event-log-file.js";
import { StoreInitializationDbError } from "./store-db-error.js";
import { activeQueueMatches, fail, InitializationError } from "./store-files.js";
import type { InitializationLogFailure } from "./store-init-sqlite.js";
import { one, verifyWriteSettings, withinTransaction } from "./store-schema.js";
import { queueSnapshot, workQueueInfo, type QueueAccess } from "./work-queue.js";
import { readQueueHistory, type WorkHistory } from "./work-history.js";
import {
  bindControlIntent,
  writeControlDigest,
  insertClaim,
  pendingClaim,
  requireClaimSlot,
  verifiedControlDigest,
  type PendingClaim,
} from "./control-receipts.js";
import {
  insertReceipt,
  verifyNotionReceipt,
  verifyNotionReceipts,
  receiptDocumentId,
  receiptDigest,
  receiptForWork,
  matchSubmission,
  parseReceipt,
  type SubmissionReceipt,
  type WorkSubmission,
} from "./work-receipts.js";

interface StoreIdentity {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
}

export interface HistoryBoundary extends StoreIdentity {
  // Omitted on version 2 so that existing intents keep their exact serialized preconditions.
  readonly queueFormat?: 3 | 4;
  readonly anchor: EventLogAnchor;
  readonly position: number;
  readonly eventId: string;
}

export interface WorkBoundary extends HistoryBoundary {
  readonly receiptSha256: string | null;
  readonly controlSha256?: string;
}

export interface WorkVersion {
  readonly revision: number;
  readonly commitSeq: number;
}

export interface WorkIntent {
  readonly base: WorkBoundary;
  readonly commitId: CommitId;
  readonly eventId: string;
  readonly createdAt: string;
  readonly bytes: Uint8Array;
  readonly events: string;
  readonly preconditions: string;
  readonly mutations: string;
  readonly receipt: SubmissionReceipt | null;
  readonly claim?: PendingClaim;
  readonly settlement?: string;
}

function hash(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function json(input: unknown): string {
  const result = canonicalJson(input);
  if (!result.ok) fail("invalid_work_state");
  return result.value;
}

export function readBoundary(
  db: DatabaseSync,
  requested: StoreIdentity,
  access: QueueAccess = "work",
): WorkBoundary {
  return readQueueState(db, requested, access).base;
}

/** A migration compares the exact ledger checked in the same snapshot as the cursor. */
export function readQueueState(db: DatabaseSync, requested: StoreIdentity, access: QueueAccess) {
  return queueSnapshot(db, () => {
    const { boundary, ledger } = readSnapshotBoundary(db, requested, access);
    const controlSha256 = boundary.queueFormat !== undefined ? verifiedControlDigest(db) : null;
    const receiptSha256 = receiptDigest(db);
    if (
      receiptSha256 !==
      one(db, "SELECT receipt_sha256 FROM main.queue_meta WHERE singleton=1")?.["receipt_sha256"]
    )
      fail("store_set_diverged");
    return {
      base: { ...boundary, receiptSha256, ...(controlSha256 !== null && { controlSha256 }) },
      ledger,
    };
  });
}

/** The confirmed cursor is independent of later intents and transient delivery evidence. */
export function readHistoryBoundary(db: DatabaseSync, requested: StoreIdentity): HistoryBoundary {
  return queueSnapshot(db, () => {
    const { boundary } = readSnapshotBoundary(db, requested, "work");
    if (boundary.queueFormat === undefined) fail("startup_required");
    return boundary;
  });
}

function readSnapshotBoundary(db: DatabaseSync, requested: StoreIdentity, access: QueueAccess) {
  const { version, ledger } = workQueueInfo(db, requested, access);
  if (version < 2) fail("startup_required");
  if (
    version === 2 &&
    db
      .prepare(
        `SELECT 1 FROM main.schema_migrations WHERE status <> 'applied' OR project_id <> ?
    OR (store_set_id IS NOT NULL AND store_set_id <> ?) LIMIT 1`,
      )
      .get(requested.projectId, requested.storeSetId)
  ) {
    fail("startup_required");
  }
  const row = one(
    db,
    `SELECT project_id, store_set_id, last_applied_event_id AS event,
    last_applied_commit_id AS id, last_applied_event_position AS position, last_append_end AS end,
    last_append_sha256 AS sha, last_append_identity AS identity FROM main.queue_meta WHERE singleton = 1
    AND disabled_at IS NULL AND disabled_reason IS NULL AND restore_detected_at IS NULL`,
  );
  if (
    !row ||
    row["project_id"] !== requested.projectId ||
    row["store_set_id"] !== requested.storeSetId
  ) {
    fail("store_set_diverged");
  }
  const id = row["id"],
    position = row["position"],
    end = row["end"];
  const event = row["event"],
    identity = row["identity"],
    sha256 = row["sha"];
  if (
    typeof id !== "string" ||
    typeof event !== "string" ||
    typeof position !== "bigint" ||
    position < 0n ||
    !Number.isSafeInteger(Number(position)) ||
    typeof end !== "bigint" ||
    end <= 0n ||
    !Number.isSafeInteger(Number(end)) ||
    typeof sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof identity !== "string" ||
    !identity
  )
    fail("store_set_diverged");
  const commitId = parseEntityId("commit", id);
  if (!commitId.ok || !parseEntityId("event", event).ok) fail("store_set_diverged");
  const boundary: HistoryBoundary = {
    projectId: requested.projectId,
    storeSetId: requested.storeSetId,
    ...((version === 3 || version === 4) && { queueFormat: version }),
    eventId: event,
    position: Number(position),
    anchor: { lastCommitId: commitId.value, end: Number(end), sha256, identity },
  };
  return { boundary, ledger };
}

export function verifyBoundary(base: HistoryBoundary, history: WorkHistory): void {
  const last = history.events.at(-1);
  if (
    !last ||
    last.id !== base.eventId ||
    last.commit.id !== base.anchor.lastCommitId ||
    base.position !== history.events.length - 1
  )
    fail("store_set_diverged");
}

export function versionOf(history: WorkHistory, id: WorkId): WorkVersion | null {
  const value = history.works.get(id);
  return value
    ? { revision: value.aggregate.work.revision, commitSeq: value.aggregate.commitSeq }
    : null;
}

/** A claim changes queue evidence and the confirmed cursor but no Work revision. */
export function prepareClaimIntent(
  base: WorkBoundary,
  history: WorkHistory,
  bytes: Uint8Array,
  mutation: unknown,
): WorkIntent {
  const change = history.commits.at(-1);
  const event = change?.events[0];
  if (
    base.queueFormat === undefined ||
    !change ||
    change.start !== base.anchor.end ||
    change.end - change.start !== bytes.length ||
    change.events.length !== 1 ||
    !event ||
    (event.type !== "control_request_accepted" && event.type !== "control_request_refused")
  )
    fail("invalid_work_state");
  const claim = pendingClaim(event, mutation);
  if (claim.kind === "refused" ? base.queueFormat !== 4 : !history.works.has(claim.input.target))
    fail("invalid_work_state");
  const mutations = json({ claim: claim.input });
  const preconditions = json({
    base,
    preparedSha256: hash(bytes),
    mutationSha256: hash(mutations),
  });
  return {
    base,
    commitId: change.id,
    eventId: event.id,
    createdAt: event.occurredAt,
    bytes,
    events: json(change.events),
    mutations,
    preconditions,
    receipt: null,
    claim,
  };
}

/** A settlement advances the log but never changes the submission or consumes another nonce. */
export function prepareSettlementIntent(
  base: WorkBoundary,
  before: WorkHistory,
  history: WorkHistory,
  bytes: Uint8Array,
): WorkIntent {
  const change = history.commits.at(-1);
  const event = change?.events[0];
  if (
    base.queueFormat === undefined ||
    !change ||
    change.start !== base.anchor.end ||
    change.end - change.start !== bytes.length ||
    change.events.length !== 1 ||
    !event ||
    (event.type !== "work_canceled" && event.type !== "control_request_completed")
  )
    fail("invalid_work_state");
  const settlement = event.causationId;
  const accepted = before.cancellations.accepted.get(settlement);
  if (!accepted || accepted.completion) fail("invalid_work_state");
  const workId = accepted.event.payload.target;
  const prior = versionOf(before, workId);
  if (!prior) fail("invalid_work_state");
  const mutations = json({ settlement });
  const preconditions = json({
    base,
    workId,
    prior,
    preparedSha256: hash(bytes),
    mutationSha256: hash(mutations),
  });
  return {
    base,
    commitId: change.id,
    eventId: event.id,
    createdAt: event.occurredAt,
    bytes,
    events: json(change.events),
    mutations,
    preconditions,
    receipt: null,
    settlement,
  };
}

export function prepareWorkIntent(
  base: WorkBoundary,
  before: WorkHistory,
  history: WorkHistory,
  bytes: Uint8Array,
  receipt: SubmissionReceipt | null,
): WorkIntent {
  const change = history.commits.at(-1);
  const event = change?.events[0];
  if (
    !change ||
    change.start !== base.anchor.end ||
    change.end - change.start !== bytes.length ||
    !event ||
    (event.type !== "work_created" && event.type !== "work_planning_started") ||
    !event.workId
  )
    fail("invalid_work_state");
  const work = history.works.get(event.workId)?.aggregate.work;
  if (!work) fail("invalid_work_state");
  if (isNotionCreation(event)) verifyNotionReceipt(event, receipt);
  else if (
    receipt &&
    (event.type !== "work_created" ||
      receiptDocumentId(work.source) === null ||
      receipt.projectId !== base.projectId ||
      receipt.commitId !== change.id ||
      receipt.workId !== event.workId)
  )
    fail("invalid_submission");
  const mutations = json({ receipt });
  const prior = versionOf(before, event.workId);
  const preconditions = json({
    base,
    workId: event.workId,
    prior,
    preparedSha256: hash(bytes),
    mutationSha256: hash(mutations),
  });
  return {
    base,
    commitId: change.id,
    eventId: event.id,
    createdAt: event.occurredAt,
    bytes,
    events: json(change.events),
    mutations,
    preconditions,
    receipt,
  };
}

function submissionOf({
  projectId: _project,
  workId: _work,
  commitId: _commit,
  fingerprint: _hash,
  ...submission
}: SubmissionReceipt): WorkSubmission {
  return submission;
}

export function requireQueue(
  db: DatabaseSync,
  base: WorkBoundary,
  intent: WorkIntent | null,
): void {
  if (json(readBoundary(db, base)) !== json(base)) fail("store_set_diverged");
  if (!intent) {
    if (db.prepare("SELECT 1 FROM main.commit_intents LIMIT 1").get()) fail("pending_commit");
    return;
  }
  if (
    !db
      .prepare(
        `SELECT 1 FROM main.commit_intents WHERE singleton=1 AND commit_id=?
    AND event_id=? AND created_at=? AND prepared_log=? AND events_json=? AND preconditions_json=?
    AND mutations_json=? AND log_failure IS NULL`,
      )
      .get(
        intent.commitId,
        intent.eventId,
        intent.createdAt,
        intent.bytes,
        intent.events,
        intent.preconditions,
        intent.mutations,
      )
  ) {
    fail("store_set_diverged");
  }
  if (intent.claim) requireClaimSlot(db, intent.claim);
  if (
    intent.settlement &&
    !db
      .prepare(
        "SELECT 1 FROM main.control_submissions WHERE event_id=? AND kind='original' AND delivery='waiting'",
      )
      .get(intent.settlement)
  )
    fail("store_set_diverged");
  if (
    intent.receipt &&
    matchSubmission(db, base.projectId, submissionOf(intent.receipt)).kind !== "new"
  ) {
    fail("store_set_diverged");
  }
}

interface LogBudgets {
  readonly maxSegmentBytes: number;
  readonly maxReadSegmentBytes?: number;
}

// With an explicit read budget the named log and the queued intent are two bounded
// inputs. The latter may be entirely absent from the log. Keep legacy combined limits.
export function intentReadLimit(options: LogBudgets, prefixLength: number): number {
  const limit = options.maxReadSegmentBytes ?? options.maxSegmentBytes - prefixLength;
  return Math.min(limit, bufferConstants.MAX_LENGTH - prefixLength);
}

export function pendingWork(
  db: DatabaseSync,
  base: WorkBoundary,
  prefix: Buffer,
  before: WorkHistory,
  options: LogBudgets,
): { intent: WorkIntent; history: WorkHistory } | null {
  // Limit the decoded receipt (including JSON escaping) independently of the event byte budget.
  const row = one(
    db,
    `SELECT log_failure,
    CASE WHEN length(prepared_log) <= ? THEN prepared_log END AS bytes,
    CASE WHEN length(CAST(mutations_json AS BLOB)) <= 524288 THEN mutations_json END AS mutation
    FROM main.commit_intents LIMIT 2`,
    intentReadLimit(options, prefix.length),
  );
  if (!row) return null;
  const failure = row["log_failure"];
  if (failure === "log_unflushable" || failure === "log_io_uncertain") fail(failure);
  const bytes = row["bytes"];
  const mutation = row["mutation"];
  if (!(bytes instanceof Uint8Array) || typeof mutation !== "string") fail("invalid_work_state");
  let raw: unknown;
  try {
    raw = JSON.parse(mutation) as unknown;
  } catch {
    fail("invalid_work_state");
  }
  if (!raw || typeof raw !== "object") fail("invalid_work_state");
  const history = readQueueHistory(Buffer.concat([prefix, bytes]), base);
  const intent =
    "claim" in raw
      ? prepareClaimIntent(base, history, bytes, raw.claim)
      : "settlement" in raw
        ? prepareSettlementIntent(base, before, history, bytes)
        : "receipt" in raw
          ? prepareWorkIntent(
              base,
              before,
              history,
              bytes,
              raw.receipt === null ? null : parseReceipt(raw.receipt),
            )
          : fail("invalid_work_state");
  requireQueue(db, base, intent);
  return { intent, history };
}

/** Validate the exact pending intent against the live, named queue before log I/O. */
export function checkQueuedAppend(
  db: DatabaseSync,
  path: string,
  scope: StoreIdentity & LogBudgets,
  anchor: EventLogAnchor,
  prefix: Buffer,
  bytes: Buffer,
): Result<void, "invalid_commit" | "queue_read_failed"> {
  try {
    if (db.isTransaction || !activeQueueMatches(db, path)) return err("invalid_commit");
    const valid = queueSnapshot(db, () => {
      const base = readBoundary(db, scope);
      if (json(base.anchor) !== json(anchor)) return false;
      const before = readQueueHistory(prefix, base);
      verifyBoundary(base, before);
      verifyNotionReceipts(db, before);
      if (base.queueFormat !== undefined) verifiedControlDigest(db, before);
      const pending = pendingWork(db, base, prefix, before, scope);
      if (!pending || !bytes.equals(pending.intent.bytes)) return false;
      // Version 2 uses this additional check only for a receipt-bound initial draft.
      const event = pending.history.events.at(-1);
      return base.queueFormat !== undefined || isNotionCreation(event);
    });
    return valid && activeQueueMatches(db, path) ? ok(undefined) : err("invalid_commit");
  } catch (cause) {
    if (cause instanceof InitializationError && cause.code === "queue_read_failed")
      return err(cause.code);
    return err(
      cause instanceof InitializationError || cause instanceof StoreInitializationDbError
        ? "invalid_commit"
        : "queue_read_failed",
    );
  }
}

export function queueWrite<T>(
  db: DatabaseSync,
  base: WorkBoundary,
  intent: WorkIntent | null,
  write: () => T,
): T {
  verifyWriteSettings(db, "queue");
  return withinTransaction(db, "BEGIN IMMEDIATE", () => {
    requireQueue(db, base, intent);
    return write();
  });
}

export function confirmReceipts(db: DatabaseSync): void {
  if (!db.isTransaction) fail("invalid_work_state");
  const result = db
    .prepare("UPDATE main.queue_meta SET receipt_sha256=? WHERE singleton=1")
    .run(receiptDigest(db));
  if (result.changes !== 1) fail("store_set_diverged");
}

export function persistWorkIntent(db: DatabaseSync, intent: WorkIntent): void {
  queueWrite(db, intent.base, null, () => insertIntent(db, intent));
}

/** Called inside the same queueWrite callback as the signature and nonce checks. */
export function insertIntent(db: DatabaseSync, intent: WorkIntent): void {
  if (!db.isTransaction) fail("invalid_work_state");
  db.prepare(
    `INSERT INTO main.commit_intents (
      singleton, commit_id, event_id, created_at, events_json, preconditions_json, mutations_json, prepared_log
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    intent.commitId,
    intent.eventId,
    intent.createdAt,
    intent.events,
    intent.preconditions,
    intent.mutations,
    intent.bytes,
  );
  if (intent.claim || intent.settlement) bindControlIntent(db, intent.base.controlSha256 ?? null);
  requireQueue(db, intent.base, intent);
}

export function holdWorkIntent(
  db: DatabaseSync,
  intent: WorkIntent,
  failure: InitializationLogFailure,
): void {
  queueWrite(db, intent.base, intent, () => {
    const result = db
      .prepare(
        "UPDATE main.commit_intents SET log_failure = ? WHERE commit_id = ? AND log_failure IS NULL",
      )
      .run(failure, intent.commitId);
    if (result.changes !== 1) fail("store_set_diverged");
    if (intent.claim || intent.settlement) bindControlIntent(db, intent.base.controlSha256 ?? null);
  });
}

export function resolveWorkIntent(
  db: DatabaseSync,
  intent: WorkIntent,
  applied: { history: WorkHistory; anchor: EventLogAnchor } | null,
): void {
  queueWrite(db, intent.base, intent, () => {
    if (applied) {
      const { history, anchor } = applied;
      const last = history.events.at(-1);
      if (
        !last ||
        last.commit.id !== intent.commitId ||
        anchor.lastCommitId !== last.commit.id ||
        anchor.end !== intent.base.anchor.end + intent.bytes.length ||
        anchor.identity !== intent.base.anchor.identity
      )
        fail("store_set_diverged");
      if (intent.claim) insertClaim(db, intent.claim, history);
      if (intent.receipt) {
        insertReceipt(db, intent.receipt);
        if (isNotionCreation(last))
          verifyNotionReceipt(last, receiptForWork(db, history.projectId, last.payload.workId));
        confirmReceipts(db);
      }
      const updated = db
        .prepare(
          `UPDATE main.queue_meta SET last_applied_event_id=?, last_applied_commit_id=?,
        last_applied_event_position=?, last_append_end=?, last_append_sha256=?, last_append_identity=?
        WHERE singleton=1 AND last_append_end=?`,
        )
        .run(
          last.id,
          last.commit.id,
          history.events.length - 1,
          anchor.end,
          anchor.sha256,
          anchor.identity,
          intent.base.anchor.end,
        );
      if (updated.changes !== 1) fail("store_set_diverged");
    }
    if (intent.settlement || (!applied && intent.claim)) {
      writeControlDigest(db, intent.base.controlSha256 ?? null);
    }
    if (
      db.prepare("DELETE FROM main.commit_intents WHERE commit_id=?").run(intent.commitId)
        .changes !== 1
    ) {
      fail("store_set_diverged");
    }
  });
}
