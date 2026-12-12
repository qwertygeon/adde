import type { DatabaseSync } from "node:sqlite";
import { fail } from "./store-db-error.js";
import {
  LEGACY_SCHEMAS,
  QUEUE_V2_TABLES,
  requireSchemaObjects,
  statement,
} from "./store-schema.js";

// Only the read-side contract. Creating or upgrading a runtime store remains a startup operation.
export const CONTROL_QUEUE_VERSION = 3;
export const CONTROL_QUEUE_SCHEMA = Object.freeze({
  ...QUEUE_V2_TABLES,
  queue_meta: QUEUE_V2_TABLES.queue_meta.replace(
    "restore_detected_at TEXT",
    "restore_detected_at TEXT, latest_restore_key_id TEXT REFERENCES control_keys(key_id)",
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
});

export function requireControlSchema(db: DatabaseSync): void {
  if (
    !db.isTransaction ||
    statement(db, "PRAGMA main.user_version").get()?.["user_version"] !==
      BigInt(CONTROL_QUEUE_VERSION) ||
    statement(db, "PRAGMA main.application_id").get()?.["application_id"] !==
      BigInt(LEGACY_SCHEMAS.queue.applicationId) ||
    db.prepare("PRAGMA main.journal_mode").get()?.["journal_mode"] !== "wal"
  )
    fail("unsupported_schema");
  requireSchemaObjects(db, CONTROL_QUEUE_SCHEMA);
}
