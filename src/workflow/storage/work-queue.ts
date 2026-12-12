import type { DatabaseSync } from "node:sqlite";
import type { ProjectId } from "../domain/index.js";
import {
  CONTROL_QUEUE_VERSION,
  REFUSAL_QUEUE_VERSION,
  requireControlSchema,
} from "./control-schema.js";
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
  const version = statement(db, "PRAGMA main.user_version").get()?.["user_version"];
  return version === BigInt(CONTROL_QUEUE_VERSION) || version === BigInt(REFUSAL_QUEUE_VERSION);
}

export type QueueAccess = "work" | "migration" | "backup";

/** Only explicitly opened migration snapshots can have a DELETE journal. */
export function requireControlMigration(db: DatabaseSync, scope: Scope, access: QueueAccess) {
  const format = requireControlSchema(db, access === "backup" ? "delete" : "wal");
  if (db.prepare("PRAGMA main.encoding").get()?.["encoding"] !== "UTF-8")
    fail("unsupported_schema");
  const ledger = readControlMigrations(
    db,
    scope.projectId,
    scope.storeSetId,
    format,
    access === "migration" ? "migration" : "work",
  );
  if (!ledger.control) fail("migration_failed");
  return { ...ledger, format, control: ledger.control };
}

/** Control rows are checked with the queue cursor. Restore history is not yet writable. */
export function workQueueInfo(db: DatabaseSync, scope: Scope, access: QueueAccess = "work") {
  return queueSnapshot(db, () => {
    if (!hasControlVersion(db)) return { version: schemaVersion(db, "queue"), ledger: null };
    const ledger = requireControlMigration(db, scope, access);
    if (
      db
        .prepare(
          `SELECT 1 FROM main.queue_meta
        WHERE latest_restore_key_id IS NOT NULL LIMIT 1`,
        )
        .get() ||
      db.prepare("SELECT 1 FROM main.control_keys WHERE restore_key_id IS NOT NULL LIMIT 1").get()
    )
      fail("startup_required");
    return { version: ledger.format, ledger };
  });
}
