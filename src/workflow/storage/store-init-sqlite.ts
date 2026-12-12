import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  canonicalJson,
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type CommitId,
  type EventId,
  type ProjectId,
  type Result,
  type UtcInstant,
} from "../domain/index.js";
import type { EventLogAnchor } from "./event-log-file.js";
import { scanEventLog } from "./event-log.js";

import { fail, sqliteResult } from "./store-db-error.js";
import {
  SCHEMA_VERSION,
  schemaVersion,
  transaction,
  createSchema,
  withinTransaction,
  one,
} from "./store-schema.js";
import { hasObservation, insertObservation } from "./store-observations.js";
export { StoreInitializationDbError } from "./store-db-error.js";
export { configureInitializationDb } from "./store-schema.js";

export interface InitialStoreIntent {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  readonly eventId: EventId;
  readonly commitId: CommitId;
  readonly occurredAt: UtcInstant;
  readonly bytes: Uint8Array;
}

export type InitializationLogFailure = "log_unflushable" | "log_io_uncertain";

type InitializationIdentity = Pick<InitialStoreIntent, "projectId" | "storeSetId" | "eventId">;
export type InitializationQueueState =
  | { readonly kind: "empty" }
  | {
      readonly kind: "pending";
      readonly intent: InitialStoreIntent;
      readonly failure: InitializationLogFailure | null;
    }
  | (InitializationIdentity & { readonly kind: "applied"; readonly anchor: EventLogAnchor });

export type InitializationProjectionState =
  | { readonly kind: "empty" }
  | (InitializationIdentity & {
      readonly kind: "applied";
      readonly commitId: CommitId;
      readonly position: 0;
    });

function string(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) fail();
  return value;
}

function parsed<T, E>(value: Result<T, E>): T {
  if (!value.ok) fail();
  return value.value;
}

function requireByteLength(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > bufferConstants.MAX_LENGTH) fail();
}

function positiveInt(value: unknown): number {
  if (typeof value !== "bigint" || value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  return Number(value);
}

function failureKind(value: unknown): InitializationLogFailure {
  if (value === "log_unflushable" || value === "log_io_uncertain") return value;
  fail();
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function initialEvent(intent: InitialStoreIntent) {
  if (!(intent.bytes instanceof Uint8Array)) fail();
  requireByteLength(intent.bytes.length);
  const scan = scanEventLog(intent.bytes, intent.projectId);
  const commit = scan.commits[0];
  const event = commit?.events[0];
  if (
    scan.issue !== null ||
    scan.interruptedLine !== null ||
    scan.verifiedEnd !== intent.bytes.length ||
    scan.commits.length !== 1 ||
    commit?.events.length !== 1 ||
    commit.id !== intent.commitId ||
    event?.type !== "store_set_initialized" ||
    event.id !== intent.eventId ||
    event.occurredAt !== intent.occurredAt ||
    event.payload.storeSetId !== intent.storeSetId
  ) {
    fail();
  }
  return event;
}

function validateIntent(intent: InitialStoreIntent): string {
  return parsed(canonicalJson([initialEvent(intent)]));
}

export function insertInitialObservation(db: DatabaseSync, intent: InitialStoreIntent): void {
  insertObservation(db, initialEvent(intent), 0);
}

function validateAnchor(intent: InitialStoreIntent, anchor: EventLogAnchor): void {
  if (
    anchor.end !== intent.bytes.length ||
    anchor.lastCommitId !== intent.commitId ||
    anchor.sha256 !== sha256(intent.bytes)
  ) {
    fail();
  }
  string(anchor.identity);
}

export function readQueue(db: DatabaseSync, maxIntentBytes: number): InitializationQueueState {
  if (
    schemaVersion(db, "queue") === SCHEMA_VERSION &&
    db
      .prepare(
        `SELECT 1 WHERE
      EXISTS (SELECT 1 FROM queue_meta WHERE receipt_sha256 IS NOT NULL)
      OR EXISTS (SELECT 1 FROM work_receipts) OR EXISTS (SELECT 1 FROM work_submission_aliases)
      OR EXISTS (SELECT 1 FROM work_submission_conflicts)`,
      )
      .get()
  )
    fail();
  const metadata = one(
    db,
    `SELECT singleton, project_id, store_set_id, last_applied_event_id, last_applied_commit_id,
     last_applied_event_position, last_append_end, last_append_sha256, last_append_identity,
     disabled_at IS NULL AND disabled_reason IS NULL AND restore_detected_at IS NULL AS initial
     FROM queue_meta LIMIT 2`,
  );
  if (!metadata) {
    if (db.prepare("SELECT 1 FROM commit_intents LIMIT 1").get()) fail();
    return { kind: "empty" };
  }
  if (metadata["singleton"] !== 1n || metadata["initial"] !== 1n) fail();

  const projectId = parsed(parseProjectId(string(metadata["project_id"])));
  const storeSetId = string(metadata["store_set_id"]);

  if (metadata["last_append_end"] === 0n) {
    if (
      metadata["last_applied_event_id"] !== null ||
      metadata["last_applied_commit_id"] !== null ||
      metadata["last_applied_event_position"] !== null ||
      metadata["last_append_sha256"] !== null ||
      metadata["last_append_identity"] !== null
    ) {
      fail();
    }
    const record = one(
      db,
      `SELECT singleton, event_id, commit_id, created_at, log_failure,
       CASE WHEN length(prepared_log) <= ? THEN prepared_log END AS prepared_log
       FROM commit_intents LIMIT 2`,
      maxIntentBytes,
    );
    const bytes = record?.["prepared_log"];
    if (record?.["singleton"] !== 1n || !(bytes instanceof Uint8Array)) fail();
    const intent: InitialStoreIntent = {
      projectId,
      storeSetId,
      eventId: parsed(parseEntityId("event", string(record["event_id"]))),
      commitId: parsed(parseEntityId("commit", string(record["commit_id"]))),
      occurredAt: parsed(parseUtcInstant(string(record["created_at"]))),
      bytes,
    };
    const eventsJson = validateIntent(intent);
    // Keep the redundant JSON inside SQLite and compare it only at the expected byte length.
    const match = db
      .prepare(
        `SELECT 1 FROM commit_intents WHERE commit_id = ? AND created_at = ?
           AND CASE WHEN length(CAST(events_json AS BLOB)) = ? THEN events_json = ? ELSE 0 END
           AND mutations_json = '{}' AND preconditions_json = '{}'`,
      )
      .get(intent.commitId, intent.occurredAt, Buffer.byteLength(eventsJson), eventsJson);
    if (!match) fail();
    const failure = record["log_failure"] === null ? null : failureKind(record["log_failure"]);
    return { kind: "pending", intent, failure };
  }

  if (
    metadata["last_applied_event_position"] !== 0n ||
    db.prepare("SELECT 1 FROM commit_intents LIMIT 1").get()
  ) {
    fail();
  }
  const hash = string(metadata["last_append_sha256"]);
  if (!/^[0-9a-f]{64}$/.test(hash)) fail();
  return {
    kind: "applied",
    projectId,
    storeSetId,
    eventId: parsed(parseEntityId("event", string(metadata["last_applied_event_id"]))),
    anchor: {
      end: positiveInt(metadata["last_append_end"]),
      lastCommitId: parsed(parseEntityId("commit", string(metadata["last_applied_commit_id"]))),
      sha256: hash,
      identity: string(metadata["last_append_identity"]),
    },
  };
}

/** Read schema, metadata and intent from one snapshot. Call outside an existing transaction. */
export function readInitializationQueue(
  db: DatabaseSync,
  maxIntentBytes: number,
): InitializationQueueState {
  requireByteLength(maxIntentBytes);
  return sqliteResult("invalid_initialization_state", () =>
    withinTransaction(db, "BEGIN", () =>
      schemaVersion(db, "queue") === 0 ? { kind: "empty" } : readQueue(db, maxIntentBytes),
    ),
  );
}

export function readProjection(
  db: DatabaseSync,
  intent?: InitialStoreIntent,
): InitializationProjectionState {
  const version = schemaVersion(db, "projection");
  const record = one(
    db,
    `SELECT singleton, schema_version, project_id, store_set_id, last_event_id,
     last_event_position, last_commit_id,
     disabled_at IS NULL AND disabled_reason IS NULL AND rebuilt_at IS NULL
       AND rebuild_scope IS NULL AS initial
     FROM projection_meta LIMIT 2`,
  );
  if (version === SCHEMA_VERSION) {
    const count = one(db, "SELECT count(*) AS n FROM event_observations");
    if (count?.["n"] !== (record ? 1n : 0n) || db.prepare("SELECT 1 FROM works LIMIT 1").get())
      fail();
    if (record && intent && !hasObservation(db, initialEvent(intent), 0)) fail();
  }
  if (!record) return { kind: "empty" };
  if (
    record["singleton"] !== 1n ||
    record["schema_version"] !== BigInt(version) ||
    record["last_event_position"] !== 0n ||
    record["initial"] !== 1n
  ) {
    fail();
  }
  return {
    kind: "applied",
    projectId: parsed(parseProjectId(string(record["project_id"]))),
    storeSetId: string(record["store_set_id"]),
    eventId: parsed(parseEntityId("event", string(record["last_event_id"]))),
    commitId: parsed(parseEntityId("commit", string(record["last_commit_id"]))),
    position: 0,
  };
}

export function readInitializationProjection(
  db: DatabaseSync,
  intent?: InitialStoreIntent,
): InitializationProjectionState {
  return sqliteResult("invalid_initialization_state", () =>
    withinTransaction(db, "BEGIN", () =>
      schemaVersion(db, "projection") === 0 ? { kind: "empty" } : readProjection(db, intent),
    ),
  );
}

export function beginInitialization(db: DatabaseSync, intent: InitialStoreIntent): void {
  const input = { ...intent, bytes: Buffer.from(intent.bytes) };
  const eventsJson = validateIntent(input);
  transaction(db, "queue", (version) => {
    if (version === 0) createSchema(db, "queue");
    if (readQueue(db, input.bytes.length).kind !== "empty") fail();
    db.prepare(
      `INSERT INTO queue_meta (singleton, project_id, store_set_id, last_append_end)
       VALUES (1, ?, ?, 0)`,
    ).run(input.projectId, input.storeSetId);
    db.prepare(
      `INSERT INTO commit_intents (
         singleton, event_id, commit_id, created_at, events_json, mutations_json,
         preconditions_json, prepared_log
       ) VALUES (1, ?, ?, ?, ?, '{}', '{}', ?)`,
    ).run(input.eventId, input.commitId, input.occurredAt, eventsJson, input.bytes);
  });
}

export function initializeProjectionSchema(db: DatabaseSync): void {
  transaction(db, "projection", (version) => {
    if (version === 0) createSchema(db, "projection");
  });
}

export function applyInitializationProjection(
  db: DatabaseSync,
  intent: InitialStoreIntent,
  anchor: EventLogAnchor,
): void {
  validateIntent(intent);
  validateAnchor(intent, anchor);
  transaction(db, "projection", (version) => {
    if (version !== SCHEMA_VERSION) fail();
    const projection = readProjection(db, intent);
    if (projection.kind === "applied") {
      if (
        projection.projectId !== intent.projectId ||
        projection.storeSetId !== intent.storeSetId ||
        projection.eventId !== intent.eventId ||
        projection.commitId !== intent.commitId
      ) {
        fail();
      }
      return;
    }
    db.prepare(
      `INSERT INTO projection_meta (
         singleton, schema_version, project_id, store_set_id,
         last_event_id, last_event_position, last_commit_id
       ) VALUES (1, ?, ?, ?, ?, 0, ?)`,
    ).run(SCHEMA_VERSION, intent.projectId, intent.storeSetId, intent.eventId, intent.commitId);
    insertInitialObservation(db, intent);
  });
}

function exactPending(
  db: DatabaseSync,
  intent: InitialStoreIntent,
): InitializationLogFailure | null {
  const queue = readQueue(db, intent.bytes.length);
  if (queue.kind !== "pending") fail();
  const pending = queue.intent;
  if (
    pending.projectId !== intent.projectId ||
    pending.storeSetId !== intent.storeSetId ||
    pending.eventId !== intent.eventId ||
    pending.commitId !== intent.commitId ||
    pending.occurredAt !== intent.occurredAt ||
    !Buffer.from(pending.bytes).equals(intent.bytes)
  ) {
    fail();
  }
  return queue.failure;
}

export function confirmInitialization(
  db: DatabaseSync,
  intent: InitialStoreIntent,
  anchor: EventLogAnchor,
): void {
  validateIntent(intent);
  validateAnchor(intent, anchor);
  transaction(db, "queue", (version) => {
    if (version !== SCHEMA_VERSION || exactPending(db, intent) !== null) fail();
    const updated = db
      .prepare(
        `UPDATE queue_meta SET last_applied_event_id = ?, last_applied_commit_id = ?,
       last_applied_event_position = 0, last_append_end = ?, last_append_sha256 = ?,
       last_append_identity = ? WHERE singleton = 1 AND last_append_end = 0`,
      )
      .run(intent.eventId, intent.commitId, anchor.end, anchor.sha256, anchor.identity);
    const removed = db
      .prepare("DELETE FROM commit_intents WHERE commit_id = ?")
      .run(intent.commitId);
    if (updated.changes !== 1 || removed.changes !== 1) fail();
  });
}

export function markInitializationLogFailure(
  db: DatabaseSync,
  intent: InitialStoreIntent,
  reason: InitializationLogFailure,
): void {
  validateIntent(intent);
  const failure = failureKind(reason);
  transaction(db, "queue", (version) => {
    if (version !== SCHEMA_VERSION) fail();
    // Retain the first failure across restarts. Keeping the intent guards the original decision.
    if (exactPending(db, intent) !== null) return;
    const updated = db
      .prepare(
        "UPDATE commit_intents SET log_failure = ? WHERE commit_id = ? AND log_failure IS NULL",
      )
      .run(failure, intent.commitId);
    if (updated.changes !== 1) fail();
  });
}
