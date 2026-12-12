import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { SqliteModule } from "../sqlite.js";
import {
  CONTROL_META_COLUMNS,
  CONTROL_QUEUE_SCHEMA,
  CONTROL_QUEUE_VERSION,
  REFUSAL_QUEUE_VERSION,
  REFUSAL_QUEUE_SCHEMA,
  type ControlFormat,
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
import { verifiedControlDigest } from "./control-receipts.js";
import { extendSubmissions, keyDigest, requireRetainedControl } from "./refusal-migration.js";
import { readQueueHistory } from "./work-history.js";
import { readQueueState, verifyBoundary, type WorkBoundary } from "./work-intent.js";
import { requireRetainedReceipts, verifyNotionReceipts } from "./work-receipts.js";
import type { WorkSession } from "./work-store-session.js";

interface MigrationContext {
  readonly sqlite: SqliteModule;
  readonly paths: InitializationPaths;
  readonly queue: DatabaseFile;
}

export type QueueUpgrade = {
  readonly kind: "upgraded" | "current";
  readonly version: ControlFormat;
};

interface QueueState {
  readonly base: WorkBoundary;
  readonly prior: ReturnType<typeof readMigrations>;
  readonly control: MigrationRecord | null;
  readonly refusal: MigrationRecord | null;
  readonly keys: string | null;
}

interface ExpectedUpgrade {
  readonly kind: QueueUpgrade["kind"];
  readonly state: QueueState;
  readonly target: ControlFormat;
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
  const access = backup ? "backup" : "migration";
  const { base, ledger } = readQueueState(db, store.options, access);
  if (ledger) {
    const { control, refusal, queue, projection } = ledger;
    return { base, prior: { queue, projection }, control, refusal, keys: keyDigest(db) };
  }
  const prior = readMigrations(db, "queue", store.options);
  return { base, prior, control: null, refusal: null, keys: null };
}

function proofSlot(target: ControlFormat) {
  return target === CONTROL_QUEUE_VERSION ? "control" : "refusal";
}

function checkFinal(db: DatabaseSync, store: WorkSession, expected: ExpectedUpgrade) {
  same(readState(db, store), expected.state);
  if (
    expected.target === CONTROL_QUEUE_VERSION &&
    (expected.kind === "upgraded" || expected.state.control?.status === "planned") &&
    expected.state.keys !== null
  )
    fail("migration_failed");
}

const LEDGER_COLUMNS = `role, from_version, to_version, project_id, store_set_id,
  backup_name, backup_sha256, migrated_at, status`;

// queue_meta is the parent of commit_intents. Keep it and the receipt tables in place.
function extendControl(db: DatabaseSync) {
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
}

function extendSchema(db: DatabaseSync, control: MigrationRecord, target: ControlFormat) {
  const tables = target === CONTROL_QUEUE_VERSION ? CONTROL_QUEUE_SCHEMA : REFUSAL_QUEUE_SCHEMA;
  if (target === REFUSAL_QUEUE_VERSION) extendSubmissions(db);
  else extendControl(db);
  db.exec("ALTER TABLE schema_migrations RENAME TO prior_migrations");
  db.exec(tables.schema_migrations);
  db.exec(
    `INSERT INTO schema_migrations (${LEDGER_COLUMNS}) SELECT ${LEDGER_COLUMNS} FROM prior_migrations`,
  );
  db.exec("DROP TABLE prior_migrations");
  db.prepare(
    `INSERT INTO schema_migrations (${LEDGER_COLUMNS})
      VALUES ('queue',?,?,?,?,?,?,?,'planned')`,
  ).run(
    target - 1,
    target,
    control.projectId,
    control.storeSetId,
    control.backup.name,
    control.backup.sha256,
    control.migratedAt,
  );
  db.exec(`PRAGMA main.user_version = ${target}`);
}

/** Caller holds the log writer and has matched the ordinary queue, projection and log. */
export async function upgradeQueue(
  context: MigrationContext,
  store: WorkSession,
  target: ControlFormat,
): Promise<ExpectedUpgrade> {
  const db = store.queue;
  try {
    const before = withinTransaction(db, "BEGIN", () => readState(db, store));
    same(before.base, store.base);
    await store.check();
    const slot = proofSlot(target);
    if (before[slot]) {
      if (before.base.queueFormat !== target) fail("migration_failed");
      return { kind: "current", state: before, target };
    }
    if ((before.base.queueFormat ?? 2) !== target - 1 || before.control?.status === "planned")
      fail("migration_failed");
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
      target,
      state: {
        ...before,
        base: { ...before.base, queueFormat: target },
        [slot]: control,
      },
    };
    configureDurability(db, "queue");
    await store.check();
    await snapshot.check();
    verifyWriteSettings(db, "queue");
    withinTransaction(db, "BEGIN IMMEDIATE", () => {
      same(readState(db, store), before);
      extendSchema(db, control, target);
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
  const { state, kind, target } = expected;
  const slot = proofSlot(target);
  const proof = state[slot];
  if (!proof || state.base.queueFormat !== target) fail("migration_failed");
  try {
    same(store.base, state.base);
    const snapshot = await reopenMigrationBackup(
      context.sqlite,
      context.paths.directory,
      "queue",
      proof.backup,
      (copy) =>
        withinTransaction(copy, "BEGIN", () => {
          const old = readState(copy, store, true);
          if ((old.base.queueFormat ?? 2) !== target - 1) fail("migration_failed");
          same(old.prior, state.prior);
          if (target === REFUSAL_QUEUE_VERSION) same(old.control, state.control);
          const prefix = store.prefix.subarray(0, old.base.anchor.end);
          verifyAnchor(prefix, store.base.anchor.identity, old.base.anchor);
          const history = readQueueHistory(prefix, old.base);
          verifyBoundary(old.base, history);
          verifyNotionReceipts(copy, history);
          if (old.base.queueFormat !== undefined) verifiedControlDigest(copy, history);
          withinTransaction(store.queue, "BEGIN", () => {
            checkFinal(store.queue, store, expected);
            requireRetainedReceipts(copy, store.queue);
            if (target === REFUSAL_QUEUE_VERSION) requireRetainedControl(copy, store.queue);
          });
          return old;
        }),
    );
    if (proof.status === "planned") {
      // No ordinary mutation can precede activation on the fresh connection.
      same(
        { ...snapshot.state, base: { ...snapshot.state.base, queueFormat: target }, [slot]: proof },
        state,
      );
      const applied: MigrationRecord = { ...proof, status: "applied" };
      const db = store.queue;
      configureDurability(db, "queue");
      await snapshot.check();
      await store.check();
      verifyWriteSettings(db, "queue");
      withinTransaction(db, "BEGIN IMMEDIATE", () => {
        checkFinal(db, store, expected);
        const result = db
          .prepare(
            "UPDATE schema_migrations SET status='applied' WHERE role='queue' AND from_version=? AND status='planned'",
          )
          .run(target - 1);
        if (result.changes !== 1) fail("migration_failed");
        checkFinal(db, store, { target, kind: "upgraded", state: { ...state, [slot]: applied } });
      });
    }
    await snapshot.check();
    await store.check();
    return { kind, version: target };
  } catch {
    fail("migration_failed");
  }
}
