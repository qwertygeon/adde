import type { DatabaseSync } from "node:sqlite";
import type { ProjectId } from "../domain/index.js";
import { CONTROL_QUEUE_VERSION, requireControlSchema } from "./control-schema.js";
import { fail } from "./store-files.js";
import { readControlMigrations } from "./store-migration-records.js";
import { schemaVersion, statement, withinTransaction } from "./store-schema.js";

interface Scope {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
}

export function queueSnapshot<T>(db: DatabaseSync, read: () => T): T {
  return db.isTransaction ? read() : withinTransaction(db, "BEGIN", read);
}

/** Version detection alone never authorizes accessing a queue. */
export function hasControlVersion(db: DatabaseSync): boolean {
  return (
    statement(db, "PRAGMA main.user_version").get()?.["user_version"] ===
    BigInt(CONTROL_QUEUE_VERSION)
  );
}

/** The current initializer always starts at v2. A work queue at v3 must have been upgraded. */
export function requireControlMigration(
  db: DatabaseSync,
  scope: Scope,
  access: "work" | "migration",
) {
  requireControlSchema(db);
  if (db.prepare("PRAGMA main.encoding").get()?.["encoding"] !== "UTF-8")
    fail("unsupported_schema");
  const ledger = readControlMigrations(db, scope.projectId, scope.storeSetId, access);
  if (!ledger.control) fail("migration_failed");
  return { ...ledger, control: ledger.control };
}

/** An ordinary writer cannot reconcile a consumed nonce or publish a control response. */
export function workQueueVersion(
  db: DatabaseSync,
  scope: Scope,
  access: "work" | "migration" = "work",
): 0 | 1 | 2 | 3 {
  return queueSnapshot(db, () => {
    if (!hasControlVersion(db)) return schemaVersion(db, "queue");
    requireControlMigration(db, scope, access);
    if (
      db
        .prepare(
          `SELECT 1 FROM main.queue_meta
        WHERE latest_restore_key_id IS NOT NULL OR control_sha256 IS NOT NULL LIMIT 1`,
        )
        .get() ||
      db
        .prepare("SELECT 1 FROM main.control_keys WHERE restore_key_id IS NOT NULL LIMIT 1")
        .get() ||
      db.prepare("SELECT 1 FROM main.control_submissions LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM main.control_nonce_windows LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM main.control_nonces LIMIT 1").get()
    )
      fail("startup_required");
    return CONTROL_QUEUE_VERSION;
  });
}
