import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { fail, sqliteResult } from "./store-db-error.js";
import { WORK_RECEIPT_TABLES } from "./work-receipts.js";

export type InitializationDbRole = "queue" | "projection";
export const SCHEMA_VERSION = 2;

// Retain the complete first-release DDL. Only an exact match can take the startup migration.
export const LEGACY_SCHEMAS = {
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

const MIGRATIONS = `CREATE TABLE schema_migrations (
  role TEXT PRIMARY KEY CHECK (role IN ('queue','projection')),
  from_version INTEGER NOT NULL CHECK (from_version = 1),
  to_version INTEGER NOT NULL CHECK (to_version = 2),
  project_id TEXT NOT NULL,
  store_set_id TEXT,
  backup_name TEXT NOT NULL UNIQUE,
  backup_sha256 TEXT NOT NULL,
  migrated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('planned','applied'))
) STRICT`;

const SCHEMAS = {
  queue: {
    ...LEGACY_SCHEMAS.queue.tables,
    queue_meta: LEGACY_SCHEMAS.queue.tables.queue_meta
      .replace("last_applied_event_position = 0", "last_applied_event_position >= 0")
      .replace(
        "restore_detected_at TEXT",
        `restore_detected_at TEXT,
        receipt_sha256 TEXT CHECK (receipt_sha256 IS NULL OR length(receipt_sha256) = 64)`,
      ),
    schema_migrations: MIGRATIONS,
    ...WORK_RECEIPT_TABLES,
  },
  projection: {
    projection_meta: LEGACY_SCHEMAS.projection.tables.projection_meta
      .replace("schema_version = 1", "schema_version = 2")
      .replace("last_event_position = 0", "last_event_position >= 0"),
    schema_migrations: MIGRATIONS,
    event_observations: `CREATE TABLE event_observations (
      event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL,
      project_id TEXT NOT NULL, work_id TEXT, task_id TEXT,
      occurred_at TEXT NOT NULL, event_position INTEGER NOT NULL CHECK (event_position >= 0),
      detail_json TEXT NOT NULL, UNIQUE (project_id, event_position)
    ) STRICT`,
    observation_task:
      "CREATE INDEX observation_task ON event_observations(task_id, event_position)",
    observation_type:
      "CREATE INDEX observation_type ON event_observations(event_type, occurred_at)",
    works: `CREATE TABLE works (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, state TEXT NOT NULL,
      title TEXT NOT NULL, objective TEXT NOT NULL, source_kind TEXT NOT NULL, source_ref TEXT,
      definition_id TEXT, definition_revision INTEGER, occurrence_id TEXT,
      plan_revision INTEGER NOT NULL CHECK (plan_revision >= 0),
      pending_proposal_id TEXT, pending_decision_json TEXT,
      completion_policy_version INTEGER NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 0),
      correlation_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT`,
    work_definition: "CREATE INDEX work_definition ON works(definition_id, state)",
  },
} as const;

// A future queue layout can reuse the exact v2 objects without changing the active version.
export const QUEUE_V2_TABLES = Object.freeze(SCHEMAS.queue);

export function statement(db: DatabaseSync, sql: string) {
  const query = db.prepare(sql);
  query.setReadBigInts(true);
  return query;
}

export function one(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row | undefined {
  const rows = statement(db, sql).all(...params);
  if (rows.length > 1) fail();
  return rows[0];
}

export function schemaVersion(db: DatabaseSync, role: InitializationDbRole): 0 | 1 | 2 {
  const version = statement(db, "PRAGMA user_version").get()?.["user_version"];
  const applicationId = statement(db, "PRAGMA application_id").get()?.["application_id"];
  const legacy = LEGACY_SCHEMAS[role];
  if (version === 0n && applicationId === 0n) {
    requireSchemaObjects(db, {});
    return 0;
  }
  if (
    (version !== 1n && version !== BigInt(SCHEMA_VERSION)) ||
    applicationId !== BigInt(legacy.applicationId)
  )
    fail("unsupported_schema");
  requireSchemaObjects(db, version === 1n ? legacy.tables : SCHEMAS[role]);
  return version === 1n ? 1 : SCHEMA_VERSION;
}

export function requireSchemaObjects(
  db: DatabaseSync,
  tables: Readonly<Record<string, string>>,
): void {
  const expected = new Map(Object.entries(tables));
  const actual = db
    .prepare(
      `SELECT type, name, CASE WHEN length(CAST(sql AS BLOB)) <= 4096 THEN sql END AS sql
       FROM main.sqlite_schema WHERE substr(name, 1, 7) <> 'sqlite_' LIMIT ?`,
    )
    .all(expected.size + 1);
  if (actual.length !== expected.size) fail("unsupported_schema");
  for (const row of actual) {
    const name = row["name"];
    if (typeof name !== "string") fail("unsupported_schema");
    const ddl = expected.get(name);
    if (
      ddl === undefined ||
      row["sql"] !== ddl ||
      row["type"] !== (ddl.startsWith("CREATE INDEX") ? "index" : "table")
    )
      fail("unsupported_schema");
    expected.delete(name);
  }
}

export function createSchema(db: DatabaseSync, role: InitializationDbRole): void {
  for (const ddl of Object.values(SCHEMAS[role])) db.exec(ddl);
  db.exec(`PRAGMA application_id = ${LEGACY_SCHEMAS[role].applicationId}`);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** Called inside the per-file migration transaction, after validating and syncing its backup. */
export function replaceInitializationSchema(db: DatabaseSync, role: InitializationDbRole): void {
  if (!db.isTransaction || schemaVersion(db, role) !== 1) fail("unsupported_schema");
  if (role === "queue") {
    db.exec("ALTER TABLE queue_meta RENAME TO old_queue_meta");
    db.exec("ALTER TABLE commit_intents RENAME TO old_intents");
    createSchema(db, role);
    db.exec(`INSERT INTO queue_meta
      SELECT singleton, project_id, store_set_id, last_applied_event_id, last_applied_commit_id,
        last_applied_event_position, last_append_end, last_append_sha256, last_append_identity,
        disabled_at, disabled_reason, restore_detected_at, NULL FROM old_queue_meta`);
    db.exec(`INSERT INTO commit_intents
      SELECT commit_id, singleton, event_id, events_json, mutations_json, preconditions_json,
        created_at, prepared_log, log_failure FROM old_intents`);
    db.exec("DROP TABLE old_intents");
    db.exec("DROP TABLE old_queue_meta");
  } else {
    db.exec("ALTER TABLE projection_meta RENAME TO old_projection_meta");
    createSchema(db, role);
    db.exec(`INSERT INTO projection_meta
      SELECT singleton, 2, project_id, store_set_id, last_event_id, last_event_position,
        last_commit_id, disabled_at, disabled_reason, rebuilt_at, rebuild_scope FROM old_projection_meta`);
    db.exec("DROP TABLE old_projection_meta");
  }
  if (schemaVersion(db, role) !== SCHEMA_VERSION) fail("unsupported_schema");
}

/** Configure an already approved writable connection. Readbacks verify settings for this connection. */
export function configureInitializationDb(db: DatabaseSync, role: InitializationDbRole): void {
  sqliteResult("sqlite_configuration_failed", () => {
    schemaVersion(db, role);
    if (db.prepare("PRAGMA journal_mode = WAL").get()?.["journal_mode"] !== "wal") {
      fail("sqlite_configuration_failed");
    }
    configureDurability(db, role);
  });
}

/** Set connection-local durability only after the caller has recognized a WAL database. */
export function configureDurability(db: DatabaseSync, role: InitializationDbRole): void {
  sqliteResult("sqlite_configuration_failed", () => {
    db.exec(role === "queue" ? "PRAGMA synchronous = FULL" : "PRAGMA synchronous = NORMAL");
    if (role === "queue" && process.platform === "darwin") {
      db.exec("PRAGMA fullfsync = ON");
      db.exec("PRAGMA checkpoint_fullfsync = ON");
    }
    verifyWriteSettings(db, role);
  });
}

export function verifyWriteSettings(db: DatabaseSync, role: InitializationDbRole): void {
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

export function withinTransaction<T>(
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
      if (db.isTransaction) db.exec("ROLLBACK");
    } catch {
      console.warn("workflow_store_sqlite_rollback_failed");
    }
    throw error;
  }
}

export function transaction(
  db: DatabaseSync,
  role: InitializationDbRole,
  operation: (version: 0 | 2) => void,
): void {
  sqliteResult("invalid_initialization_state", () => {
    const version = schemaVersion(db, role);
    if (version === 1) fail("unsupported_schema");
    verifyWriteSettings(db, role);
    withinTransaction(db, "BEGIN IMMEDIATE", () => {
      if (schemaVersion(db, role) !== version) fail();
      operation(version);
    });
  });
}
