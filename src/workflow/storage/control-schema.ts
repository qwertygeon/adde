import type { DatabaseSync } from "node:sqlite";
import { fail } from "./store-db-error.js";
import {
  LEGACY_SCHEMAS,
  QUEUE_V2_TABLES,
  requireSchemaObjects,
  statement,
} from "./store-schema.js";

// Adding columns in place preserves queue_meta and every existing foreign-key reference.
export const CONTROL_META_COLUMNS = Object.freeze([
  "latest_restore_key_id TEXT REFERENCES control_keys(key_id)",
  "control_sha256 TEXT CHECK (control_sha256 IS NULL OR length(control_sha256) = 64)",
]);
export const CONTROL_QUEUE_VERSION = 3;
export const CONTROL_QUEUE_SCHEMA = Object.freeze({
  ...QUEUE_V2_TABLES,
  queue_meta: QUEUE_V2_TABLES.queue_meta.replace(
    /\) STRICT$/,
    `, ${CONTROL_META_COLUMNS.join(", ")}) STRICT`,
  ),
  schema_migrations: `CREATE TABLE schema_migrations (
    role TEXT NOT NULL CHECK (role IN ('queue','projection')),
    from_version INTEGER NOT NULL, to_version INTEGER NOT NULL,
    project_id TEXT NOT NULL, store_set_id TEXT,
    backup_name TEXT NOT NULL UNIQUE, backup_sha256 TEXT NOT NULL, migrated_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('planned','applied')),
    PRIMARY KEY (role, from_version),
    CHECK ((from_version = 1 AND to_version = 2)
      OR (role = 'queue' AND from_version = 2 AND to_version = 3))
  ) STRICT`,
  control_keys: `CREATE TABLE control_keys (
    key_id TEXT PRIMARY KEY, restore_key_id TEXT REFERENCES control_keys(key_id),
    holder_label TEXT NOT NULL, algorithm TEXT NOT NULL, key_version INTEGER NOT NULL,
    secret_ref TEXT NOT NULL UNIQUE,
    issued_at TEXT NOT NULL, revoked_at TEXT, revocation_reason TEXT, last_verified_at TEXT,
    UNIQUE (key_id COLLATE NOCASE),
    CHECK (length(CAST(key_id AS BLOB)) BETWEEN 1 AND 64 AND instr(key_id,char(0)) = 0
      AND key_id GLOB '[A-Za-z0-9]*' AND key_id NOT GLOB '*[^A-Za-z0-9_-]*'),
    CHECK ((revoked_at IS NULL) = (revocation_reason IS NULL))
  ) STRICT`,
  active_keys: "CREATE INDEX active_keys ON control_keys(revoked_at)",
  control_nonces: `CREATE TABLE control_nonces (
    key_id TEXT NOT NULL REFERENCES control_keys(key_id), nonce TEXT NOT NULL,
    request_id TEXT NOT NULL, consumed_at TEXT NOT NULL, PRIMARY KEY (key_id, nonce)
  ) STRICT`,
  control_submissions: `CREATE TABLE control_submissions (
    submission_id TEXT PRIMARY KEY CHECK (length(CAST(submission_id AS BLOB)) BETWEEN 1 AND 64
      AND instr(submission_id,char(0)) = 0 AND submission_id GLOB '[A-Za-z0-9]*'
      AND submission_id NOT GLOB '*[^A-Za-z0-9_-]*'),
    event_id TEXT NOT NULL UNIQUE CHECK (length(CAST(event_id AS BLOB)) BETWEEN 5 AND 68
      AND instr(event_id,char(0)) = 0 AND event_id GLOB 'evt_*'
      AND substr(event_id,5) NOT GLOB '*[^A-Za-z0-9]*'),
    kind TEXT NOT NULL CHECK (kind IN ('original','replay')),
    delivery TEXT NOT NULL CHECK (delivery IN ('waiting','published','collected')),
    UNIQUE (event_id, kind)
  ) STRICT`,
  submission_delivery:
    "CREATE INDEX submission_delivery ON control_submissions(delivery, submission_id)",
  control_nonce_windows: `CREATE TABLE control_nonce_windows (
    key_id TEXT NOT NULL, nonce TEXT NOT NULL, acceptance_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind = 'original'),
    retain_through_ms INTEGER NOT NULL CHECK (retain_through_ms BETWEEN -9007199254740991 AND 9007199254740991),
    PRIMARY KEY (key_id, nonce),
    FOREIGN KEY (key_id, nonce) REFERENCES control_nonces(key_id, nonce),
    FOREIGN KEY (acceptance_id, kind) REFERENCES control_submissions(event_id, kind)
  ) STRICT`,
});

export const REFUSAL_QUEUE_VERSION = 4;
export type ControlFormat = typeof CONTROL_QUEUE_VERSION | typeof REFUSAL_QUEUE_VERSION;
export const REFUSAL_QUEUE_SCHEMA = Object.freeze({
  ...CONTROL_QUEUE_SCHEMA,
  schema_migrations: CONTROL_QUEUE_SCHEMA.schema_migrations.replace(
    "AND to_version = 3))",
    "AND to_version = 3) OR (role = 'queue' AND from_version = 3 AND to_version = 4))",
  ),
  control_submissions: CONTROL_QUEUE_SCHEMA.control_submissions.replace(
    "IN ('original','replay')",
    "IN ('original','replay','refused')",
  ),
});

export function requireControlSchema(
  db: DatabaseSync,
  journal: "wal" | "delete" = "wal",
): ControlFormat {
  const version = statement(db, "PRAGMA main.user_version").get()?.["user_version"];
  if (
    !db.isTransaction ||
    (version !== BigInt(CONTROL_QUEUE_VERSION) && version !== BigInt(REFUSAL_QUEUE_VERSION)) ||
    statement(db, "PRAGMA main.application_id").get()?.["application_id"] !==
      BigInt(LEGACY_SCHEMAS.queue.applicationId) ||
    db.prepare("PRAGMA main.journal_mode").get()?.["journal_mode"] !== journal
  )
    fail("unsupported_schema");
  const refusal = version === BigInt(REFUSAL_QUEUE_VERSION);
  requireSchemaObjects(db, refusal ? REFUSAL_QUEUE_SCHEMA : CONTROL_QUEUE_SCHEMA);
  // Preflight and history readers skip the delivery digest. Keep unsupported
  // submission kinds out of those paths as well.
  if (
    db
      .prepare(
        `SELECT 1 FROM main.control_submissions WHERE kind IS NULL
        OR (kind NOT IN ('original','replay') AND (?=0 OR kind!='refused')) LIMIT 1`,
      )
      .get(refusal ? 1 : 0)
  )
    fail("unsupported_schema");
  return refusal ? REFUSAL_QUEUE_VERSION : CONTROL_QUEUE_VERSION;
}
