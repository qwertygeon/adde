import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { SqliteModule } from "../sqlite.js";
import {
  CONTROL_META_COLUMNS,
  CONTROL_QUEUE_SCHEMA,
  CONTROL_QUEUE_VERSION,
} from "./control-schema.js";
import {
  fail,
  observeDatabase,
  type DatabaseFile,
  type DatabaseObservation,
  type InitializationPaths,
} from "./store-files.js";
import { verifyAnchor } from "./store-initialization.js";
import { checkMigrationIntegrity } from "./store-migration.js";
import { createMigrationBackup, reopenMigrationBackup } from "./store-migration-backup.js";
import { readMigrations, type MigrationRecord } from "./store-migration-records.js";
import {
  configureDurability,
  statement,
  verifyWriteSettings,
  withinTransaction,
} from "./store-schema.js";
import { readHistory } from "./work-history.js";
import { readBoundary, verifyBoundary, type WorkBoundary } from "./work-intent.js";
import { requireControlMigration } from "./work-queue.js";
import { requireRetainedReceipts } from "./work-receipts.js";
import type { WorkSession } from "./work-store-session.js";

interface MigrationContext {
  readonly sqlite: SqliteModule;
  readonly paths: InitializationPaths;
  readonly queue: DatabaseFile;
}

export type QueueUpgrade = { readonly kind: "upgraded" | "current"; readonly version: 3 };

interface QueueState {
  readonly base: WorkBoundary;
  readonly prior: ReturnType<typeof readMigrations>;
  readonly control: MigrationRecord | null;
}

interface ExpectedUpgrade {
  readonly kind: QueueUpgrade["kind"];
  readonly state: QueueState;
}

/** Pin existing auxiliaries while their connections are in use. A close can remove them. */
export function guardMigrationFiles(paths: InitializationPaths, ...files: DatabaseObservation[]) {
  return async () => {
    for (const [index, before] of files.entries()) {
      const after = await observeDatabase(paths, before.path);
      if (
        before.identity !== after.identity ||
        (before.wal !== null && before.wal !== after.wal) ||
        (before.shm !== null && before.shm !== after.shm)
      )
        fail("unsafe_path");
      files[index] = after;
    }
  };
}

function same(left: unknown, right: unknown) {
  if (!isDeepStrictEqual(left, right)) fail("migration_failed");
}

function readState(db: DatabaseSync, store: WorkSession, backup = false): QueueState {
  if (
    !db.isTransaction ||
    db.prepare("PRAGMA main.encoding").get()?.["encoding"] !== "UTF-8" ||
    db.prepare("PRAGMA main.journal_mode").get()?.["journal_mode"] !==
      (backup ? "delete" : "wal") ||
    statement(db, "PRAGMA foreign_keys").get()?.["foreign_keys"] !== 1n ||
    db.prepare("SELECT 1 FROM main.commit_intents LIMIT 1").get()
  )
    fail("migration_failed");
  checkMigrationIntegrity(db);
  const base = readBoundary(db, store.options, "migration");
  if (base.queueFormat === 3) {
    if (backup) fail("migration_failed");
    const { control, ...prior } = requireControlMigration(db, base, "migration");
    return { base, prior, control };
  }
  const prior = readMigrations(db, "queue", store.options);
  return { base, prior, control: null };
}

function checkFinal(db: DatabaseSync, store: WorkSession, expected: ExpectedUpgrade) {
  same(readState(db, store), expected.state);
  if (
    (expected.kind === "upgraded" || expected.state.control?.status === "planned") &&
    db.prepare("SELECT 1 FROM main.control_keys LIMIT 1").get()
  )
    fail("migration_failed");
}

const LEDGER_COLUMNS = `role, from_version, to_version, project_id, store_set_id,
  backup_name, backup_sha256, migrated_at, status`;

// queue_meta is the parent of commit_intents. Keep it and the receipt tables in place.
function extendSchema(db: DatabaseSync, control: MigrationRecord) {
  const tables = CONTROL_QUEUE_SCHEMA;
  for (const ddl of [
    tables.control_keys,
    tables.active_keys,
    tables.control_nonces,
    tables.control_submissions,
    tables.submission_delivery,
    tables.control_nonce_windows,
  ])
    db.exec(ddl);
  for (const column of CONTROL_META_COLUMNS) db.exec(`ALTER TABLE queue_meta ADD COLUMN ${column}`);
  db.exec("ALTER TABLE schema_migrations RENAME TO prior_migrations");
  db.exec(tables.schema_migrations);
  db.exec(
    `INSERT INTO schema_migrations (${LEDGER_COLUMNS}) SELECT ${LEDGER_COLUMNS} FROM prior_migrations`,
  );
  db.exec("DROP TABLE prior_migrations");
  db.prepare(
    `INSERT INTO schema_migrations (${LEDGER_COLUMNS})
      VALUES ('queue',2,3,?,?,?,?,?,'planned')`,
  ).run(
    control.projectId,
    control.storeSetId,
    control.backup.name,
    control.backup.sha256,
    control.migratedAt,
  );
  db.exec(`PRAGMA main.user_version = ${CONTROL_QUEUE_VERSION}`);
}

/** Caller holds the log writer and has matched the ordinary queue, projection and log. */
export async function upgradeQueue(
  context: MigrationContext,
  store: WorkSession,
): Promise<ExpectedUpgrade> {
  const db = store.queue;
  try {
    const before = withinTransaction(db, "BEGIN", () => readState(db, store));
    same(before.base, store.base);
    await store.check();
    if (before.control) return { kind: "current", state: before };
    const snapshot = await createMigrationBackup(
      context.sqlite,
      context.paths,
      context.queue,
      "queue",
      store.check,
      (copy) => withinTransaction(copy, "BEGIN", () => readState(copy, store, true)),
    );
    same(snapshot.state, before);
    const control: MigrationRecord = {
      role: "queue",
      projectId: before.base.projectId,
      storeSetId: before.base.storeSetId,
      backup: snapshot.backup,
      status: "planned",
      migratedAt: new Date().toISOString(),
    };
    const expected: ExpectedUpgrade = {
      kind: "upgraded",
      state: {
        base: { ...before.base, queueFormat: CONTROL_QUEUE_VERSION },
        prior: before.prior,
        control,
      },
    };
    configureDurability(db, "queue");
    await store.check();
    await snapshot.check();
    verifyWriteSettings(db, "queue");
    withinTransaction(db, "BEGIN IMMEDIATE", () => {
      same(readState(db, store), before);
      extendSchema(db, control);
      checkFinal(db, store, expected);
    });
    await store.check();
    await snapshot.check();
    return expected;
  } catch {
    fail("migration_failed");
  }
}

/** On retry the log and receipts may have grown. Only their old contents must be retained. */
export async function verifyUpgradedQueue(
  context: MigrationContext,
  store: WorkSession,
  expected: ExpectedUpgrade,
): Promise<QueueUpgrade> {
  const { state, kind } = expected;
  if (!state.control) fail("migration_failed");
  try {
    same(store.base, state.base);
    const snapshot = await reopenMigrationBackup(
      context.sqlite,
      context.paths.directory,
      "queue",
      state.control.backup,
      (copy) =>
        withinTransaction(copy, "BEGIN", () => {
          const old = readState(copy, store, true);
          same(old.prior, state.prior);
          const prefix = store.prefix.subarray(0, old.base.anchor.end);
          verifyAnchor(prefix, store.base.anchor.identity, old.base.anchor);
          verifyBoundary(old.base, readHistory(prefix, old.base.projectId, old.base.storeSetId));
          withinTransaction(store.queue, "BEGIN", () => {
            checkFinal(store.queue, store, expected);
            requireRetainedReceipts(copy, store.queue);
          });
          return old;
        }),
    );
    if (state.control.status === "planned") {
      // The physical upgrade is durable. Only a fresh connection can make it available.
      same({ ...snapshot.state.base, queueFormat: CONTROL_QUEUE_VERSION }, state.base);
      const applied: MigrationRecord = { ...state.control, status: "applied" };
      const db = store.queue;
      configureDurability(db, "queue");
      await snapshot.check();
      await store.check();
      verifyWriteSettings(db, "queue");
      withinTransaction(db, "BEGIN IMMEDIATE", () => {
        checkFinal(db, store, expected);
        const result = db
          .prepare(
            "UPDATE schema_migrations SET status='applied' WHERE role='queue' AND from_version=2 AND status='planned'",
          )
          .run();
        if (result.changes !== 1) fail("migration_failed");
        checkFinal(db, store, { kind: "upgraded", state: { ...state, control: applied } });
      });
    }
    await snapshot.check();
    await store.check();
    return { kind, version: CONTROL_QUEUE_VERSION };
  } catch {
    fail("migration_failed");
  }
}
