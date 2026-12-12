import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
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

export interface InitialStoreIntent {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  readonly eventId: EventId;
  readonly commitId: CommitId;
  readonly occurredAt: UtcInstant;
  readonly bytes: Uint8Array;
}

export type InitializationLogFailure = "log_unflushable" | "log_io_uncertain";
type InitializationDbRole = "queue" | "projection";
type InitializationDbErrorCode =
  "unsupported_schema" | "invalid_initialization_state" | "sqlite_configuration_failed";

export class StoreInitializationDbError extends Error {
  constructor(readonly code: InitializationDbErrorCode) {
    super(code);
    this.name = "StoreInitializationDbError";
  }
}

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

const SCHEMA_VERSION = 1;

const SCHEMAS = {
  queue: {
    applicationId: 0x41444451,
    tables: {
      commit_intents: `CREATE TABLE commit_intents (
        commit_id TEXT PRIMARY KEY,
        singleton INTEGER NOT NULL UNIQUE CHECK (singleton = 1) REFERENCES queue_meta(singleton),
        event_id TEXT NOT NULL,
        events_json TEXT NOT NULL,
        mutations_json TEXT NOT NULL,
        preconditions_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        prepared_log BLOB NOT NULL CHECK (length(prepared_log) > 0),
        log_failure TEXT CHECK (log_failure IN ('log_unflushable', 'log_io_uncertain'))
      ) STRICT`,
      queue_meta: `CREATE TABLE queue_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        project_id TEXT NOT NULL,
        store_set_id TEXT NOT NULL,
        last_applied_event_id TEXT,
        last_applied_commit_id TEXT,
        last_applied_event_position INTEGER CHECK (last_applied_event_position = 0),
        last_append_end INTEGER NOT NULL CHECK (last_append_end >= 0),
        last_append_sha256 TEXT,
        last_append_identity TEXT,
        disabled_at TEXT,
        disabled_reason TEXT,
        restore_detected_at TEXT
      ) STRICT`,
    },
  },
  projection: {
    applicationId: 0x41444450,
    tables: {
      projection_meta: `CREATE TABLE projection_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        schema_version INTEGER NOT NULL CHECK (schema_version = 1),
        project_id TEXT NOT NULL,
        store_set_id TEXT NOT NULL,
        last_event_id TEXT NOT NULL,
        last_event_position INTEGER NOT NULL CHECK (last_event_position = 0),
        last_commit_id TEXT NOT NULL,
        disabled_at TEXT,
        disabled_reason TEXT,
        rebuilt_at TEXT,
        rebuild_scope TEXT
      ) STRICT`,
    },
  },
} as const;

type Row = Record<string, SQLOutputValue>;

function fail(code: InitializationDbErrorCode = "invalid_initialization_state"): never {
  throw new StoreInitializationDbError(code);
}

function sqliteResult<T>(code: InitializationDbErrorCode, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof StoreInitializationDbError) throw error;
    fail(code);
  }
}

function statement(db: DatabaseSync, sql: string) {
  const query = db.prepare(sql);
  query.setReadBigInts(true);
  return query;
}

function one(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row | undefined {
  const rows = statement(db, sql).all(...params);
  if (rows.length > 1) fail();
  return rows[0];
}

function schemaVersion(db: DatabaseSync, role: InitializationDbRole): 0 | 1 {
  const version = statement(db, "PRAGMA user_version").get()?.["user_version"];
  const applicationId = statement(db, "PRAGMA application_id").get()?.["application_id"];
  const schema = SCHEMAS[role];
  const tables = Object.entries(schema.tables);
  const actual = db
    .prepare(
      `SELECT type, name, CASE WHEN length(sql) <= 4096 THEN sql END AS sql
       FROM sqlite_schema WHERE substr(name, 1, 7) <> 'sqlite_' ORDER BY name LIMIT 3`,
    )
    .all();
  if (version === 0n && applicationId === 0n && actual.length === 0) return 0;
  if (
    version !== BigInt(SCHEMA_VERSION) ||
    applicationId !== BigInt(schema.applicationId) ||
    actual.length !== tables.length ||
    !tables.every(([name, sql], index) => {
      const table = actual[index];
      return table?.["type"] === "table" && table["name"] === name && table["sql"] === sql;
    })
  ) {
    fail("unsupported_schema");
  }
  return SCHEMA_VERSION;
}

function createSchema(db: DatabaseSync, role: InitializationDbRole): void {
  const schema = SCHEMAS[role];
  for (const table of Object.values(schema.tables)) db.exec(table);
  db.exec(`PRAGMA application_id = ${schema.applicationId}`);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** Configure an already approved writable connection. Readbacks verify settings for this connection. */
export function configureInitializationDb(db: DatabaseSync, role: InitializationDbRole): void {
  sqliteResult("sqlite_configuration_failed", () => {
    schemaVersion(db, role);
    if (db.prepare("PRAGMA journal_mode = WAL").get()?.["journal_mode"] !== "wal") {
      fail("sqlite_configuration_failed");
    }
    db.exec(role === "queue" ? "PRAGMA synchronous = FULL" : "PRAGMA synchronous = NORMAL");
    if (role === "queue" && process.platform === "darwin") {
      db.exec("PRAGMA fullfsync = ON");
      db.exec("PRAGMA checkpoint_fullfsync = ON");
    }
    verifyWriteSettings(db, role);
  });
}

function verifyWriteSettings(db: DatabaseSync, role: InitializationDbRole): void {
  if (
    db.prepare("PRAGMA journal_mode").get()?.["journal_mode"] !== "wal" ||
    statement(db, "PRAGMA synchronous").get()?.["synchronous"] !== (role === "queue" ? 2n : 1n) ||
    (role === "queue" &&
      process.platform === "darwin" &&
      (statement(db, "PRAGMA fullfsync").get()?.["fullfsync"] !== 1n ||
        statement(db, "PRAGMA checkpoint_fullfsync").get()?.["checkpoint_fullfsync"] !== 1n))
  ) {
    fail("sqlite_configuration_failed");
  }
}

function withinTransaction<T>(
  db: DatabaseSync,
  begin: "BEGIN" | "BEGIN IMMEDIATE",
  operation: () => T,
): T {
  db.exec(begin);
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      console.warn("workflow_initialization_sqlite_rollback_failed");
    }
    throw error;
  }
}

function transaction(
  db: DatabaseSync,
  role: InitializationDbRole,
  operation: (version: 0 | 1) => void,
): void {
  sqliteResult("invalid_initialization_state", () => {
    const version = schemaVersion(db, role);
    verifyWriteSettings(db, role);
    withinTransaction(db, "BEGIN IMMEDIATE", () => {
      if (schemaVersion(db, role) !== version) fail();
      operation(version);
    });
  });
}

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

function validateIntent(intent: InitialStoreIntent): string {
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
  return parsed(canonicalJson([event]));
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

function readQueue(db: DatabaseSync, maxIntentBytes: number): InitializationQueueState {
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

function readProjection(db: DatabaseSync): InitializationProjectionState {
  const record = one(
    db,
    `SELECT singleton, schema_version, project_id, store_set_id, last_event_id,
     last_event_position, last_commit_id,
     disabled_at IS NULL AND disabled_reason IS NULL AND rebuilt_at IS NULL
       AND rebuild_scope IS NULL AS initial
     FROM projection_meta LIMIT 2`,
  );
  if (!record) return { kind: "empty" };
  if (
    record["singleton"] !== 1n ||
    record["schema_version"] !== BigInt(SCHEMA_VERSION) ||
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

export function readInitializationProjection(db: DatabaseSync): InitializationProjectionState {
  return sqliteResult("invalid_initialization_state", () =>
    withinTransaction(db, "BEGIN", () =>
      schemaVersion(db, "projection") === 0 ? { kind: "empty" } : readProjection(db),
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
    const projection = readProjection(db);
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
