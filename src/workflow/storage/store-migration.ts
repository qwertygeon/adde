import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { parseUtcInstant, type ProjectId } from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import { fail, withDatabase, type DatabaseFile, type InitializationPaths } from "./store-files.js";
import {
  insertInitialObservation,
  readProjection,
  readQueue,
  type InitialStoreIntent,
  type InitializationProjectionState,
  type InitializationQueueState,
} from "./store-init-sqlite.js";
import {
  createMigrationBackup,
  isMigrationBackupName,
  reopenMigrationBackup,
  type BackupSnapshot,
  type MigrationBackup,
} from "./store-migration-backup.js";
import {
  configureInitializationDb,
  replaceInitializationSchema,
  SCHEMA_VERSION,
  schemaVersion,
  statement,
  withinTransaction,
  type InitializationDbRole,
} from "./store-schema.js";

interface MigrationInput {
  readonly sqlite: SqliteModule;
  readonly paths: InitializationPaths;
  readonly queue: DatabaseFile;
  readonly projection: DatabaseFile;
  readonly projectId: ProjectId;
  readonly intent: InitialStoreIntent | null;
  readonly maxSegmentBytes: number;
  check(): Promise<void>;
}

interface MigrationRecord {
  readonly role: InitializationDbRole;
  readonly projectId: ProjectId;
  readonly storeSetId: string | null;
  readonly backup: MigrationBackup;
  readonly migratedAt: string;
  readonly status: "planned" | "applied";
}

type InitialState = InitializationQueueState | InitializationProjectionState;
type Probe =
  | { readonly version: 0 }
  | { readonly version: 1; readonly state: InitialState }
  | {
      readonly version: 2;
      readonly queue: MigrationRecord | null;
      readonly projection: MigrationRecord | null;
    };

type MigrationScope = Pick<MigrationInput, "projectId" | "maxSegmentBytes">;

function readMigrations(db: DatabaseSync, role: InitializationDbRole, input: MigrationScope) {
  const rows = statement(
    db,
    `SELECT role, from_version, to_version,
       CASE WHEN length(project_id) <= ? THEN project_id END AS project_id,
       CASE WHEN length(CAST(store_set_id AS BLOB)) <= ? THEN store_set_id
         WHEN store_set_id IS NOT NULL THEN 1 END AS store_set_id,
       CASE WHEN length(backup_name) <= 64 THEN backup_name END AS backup_name,
       CASE WHEN length(backup_sha256) = 64 THEN backup_sha256 END AS backup_sha256,
       CASE WHEN length(migrated_at) = 24 THEN migrated_at END AS migrated_at, status
     FROM schema_migrations LIMIT 3`,
  ).all(input.projectId.length, input.maxSegmentBytes);
  const result: Record<InitializationDbRole, MigrationRecord | null> = {
    queue: null,
    projection: null,
  };
  for (const row of rows) {
    const migrationRole = row["role"];
    const storeSetId = row["store_set_id"];
    const name = row["backup_name"];
    const sha256 = row["backup_sha256"];
    const migratedAt = row["migrated_at"];
    const status = row["status"];
    if (
      (migrationRole !== "queue" && migrationRole !== "projection") ||
      result[migrationRole] !== null ||
      (role === "projection" && migrationRole !== role) ||
      row["from_version"] !== 1n ||
      row["to_version"] !== BigInt(SCHEMA_VERSION) ||
      row["project_id"] !== input.projectId ||
      (storeSetId !== null && (typeof storeSetId !== "string" || storeSetId.length === 0)) ||
      typeof name !== "string" ||
      !isMigrationBackupName(name, migrationRole) ||
      typeof sha256 !== "string" ||
      sha256.length !== 64 ||
      !/^[0-9a-f]+$/.test(sha256) ||
      typeof migratedAt !== "string" ||
      !parseUtcInstant(migratedAt).ok ||
      (status !== "applied" &&
        (status !== "planned" || role !== "queue" || migrationRole !== "projection"))
    ) {
      fail("migration_failed");
    }
    result[migrationRole] = {
      role: migrationRole,
      projectId: input.projectId,
      storeSetId,
      backup: { name, sha256 },
      migratedAt,
      status,
    };
  }
  if (role === "queue" && result.projection && !result.queue) fail("migration_failed");
  return result;
}

/** Preflight for every new writer and for reopening the current format. Only startup migrates. */
export async function requireCurrentStores(
  input: Pick<MigrationInput, "sqlite" | "paths" | "queue" | "projection"> &
    MigrationScope & { readonly storeSetId: string | null },
): Promise<void> {
  async function read(role: InitializationDbRole) {
    const file = input[role];
    if (file.identity === null) return null;
    return withDatabase(input.sqlite, input.paths, file, true, (db) =>
      withinTransaction(db, "BEGIN", () => {
        const version = schemaVersion(db, role);
        if (version === 1) fail("startup_required");
        if (version === 0) return null;
        const records = readMigrations(db, role, input);
        for (const record of Object.values(records)) {
          if (record && record.status !== "applied") fail("startup_required");
          if (record && record.storeSetId !== null && record.storeSetId !== input.storeSetId)
            fail("migration_failed");
        }
        return records;
      }),
    );
  }
  const queue = await read("queue");
  const projection = await read("projection");
  // Rebuilding a projection does not reproduce technical metadata. Any surviving proof must match.
  if (projection?.projection) checkEqual(projection.projection, queue?.projection);
}

function checkIntegrity(db: DatabaseSync): void {
  if (
    db.prepare("PRAGMA integrity_check(1)").get()?.["integrity_check"] !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get() !== undefined
  ) {
    fail("migration_failed");
  }
}

function readState(
  db: DatabaseSync,
  input: MigrationInput,
  role: InitializationDbRole,
): InitialState {
  const intent = input.intent;
  const state =
    role === "queue"
      ? readQueue(db, input.maxSegmentBytes)
      : readProjection(db, intent ?? undefined);
  if (state.kind === "empty") {
    if (role === "queue" && intent !== null) fail("migration_failed");
    return state;
  }
  if (intent === null || intent.projectId !== input.projectId) fail("migration_failed");
  const identity = state.kind === "pending" ? state.intent : state;
  if (
    identity.projectId !== intent.projectId ||
    identity.storeSetId !== intent.storeSetId ||
    identity.eventId !== intent.eventId
  ) {
    fail("migration_failed");
  }
  if (state.kind === "pending") {
    if (
      state.intent.commitId !== intent.commitId ||
      state.intent.occurredAt !== intent.occurredAt ||
      !Buffer.from(state.intent.bytes).equals(intent.bytes)
    ) {
      fail("migration_failed");
    }
  } else if ("anchor" in state) {
    const { anchor } = state;
    if (
      anchor.lastCommitId !== intent.commitId ||
      anchor.end !== intent.bytes.length ||
      anchor.sha256 !== createHash("sha256").update(intent.bytes).digest("hex")
    ) {
      fail("migration_failed");
    }
  } else if (state.commitId !== intent.commitId) {
    fail("migration_failed");
  }
  return state;
}

function readLegacy(db: DatabaseSync, input: MigrationInput, role: InitializationDbRole) {
  if (schemaVersion(db, role) !== 1) fail("migration_failed");
  checkIntegrity(db);
  return readState(db, input, role);
}

function checkEqual(actual: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(actual, expected)) fail("migration_failed");
}

async function probe(input: MigrationInput, role: InitializationDbRole): Promise<Probe> {
  const file = input[role];
  if (file.identity === null) return { version: 0 };
  return withDatabase(input.sqlite, input.paths, file, true, (db) =>
    withinTransaction(db, "BEGIN", (): Probe => {
      const version = schemaVersion(db, role);
      if (version === 0) return { version };
      if (version === 1) return { version, state: readLegacy(db, input, role) };
      return { version, ...readMigrations(db, role, input) };
    }),
  );
}

function insertMigration(db: DatabaseSync, record: MigrationRecord): void {
  db.prepare(
    `INSERT INTO schema_migrations (
       role, from_version, to_version, project_id, store_set_id, backup_name,
       backup_sha256, migrated_at, status
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.role,
    SCHEMA_VERSION,
    record.projectId,
    record.storeSetId,
    record.backup.name,
    record.backup.sha256,
    record.migratedAt,
    record.status,
  );
}

function newRecord(
  input: MigrationInput,
  role: InitializationDbRole,
  backup: MigrationBackup,
  status: MigrationRecord["status"],
): MigrationRecord {
  return {
    role,
    projectId: input.projectId,
    storeSetId: input.intent?.storeSetId ?? null,
    backup,
    migratedAt: new Date().toISOString(),
    status,
  };
}

function createBackup(input: MigrationInput, role: InitializationDbRole) {
  return createMigrationBackup(input.sqlite, input.paths, input[role], role, input.check, (db) =>
    withinTransaction(db, "BEGIN", () => readLegacy(db, input, role)),
  );
}

function reopenBackup(input: MigrationInput, record: MigrationRecord) {
  if (record.storeSetId !== (input.intent?.storeSetId ?? null)) fail("migration_failed");
  return reopenMigrationBackup(
    input.sqlite,
    input.paths.directory,
    record.role,
    record.backup,
    (db) => withinTransaction(db, "BEGIN", () => readLegacy(db, input, record.role)),
  );
}

async function replaceLegacy(
  input: MigrationInput,
  original: InitialState,
  snapshot: BackupSnapshot<InitialState>,
  record: MigrationRecord,
  related?: MigrationRecord,
): Promise<void> {
  const { role } = record;
  checkEqual(snapshot.state, original);
  if (input[role].identity === null) fail("migration_failed");
  await withDatabase(input.sqlite, input.paths, input[role], false, async (db, checkFile) => {
    await checkFile();
    await snapshot.check();
    await input.check();
    withinTransaction(db, "BEGIN", () => checkEqual(readLegacy(db, input, role), original));
    configureInitializationDb(db, role);
    // The projection commit must be durable before the queue can mark the plan applied.
    if (role === "projection") {
      db.exec("PRAGMA synchronous = FULL");
      if (process.platform === "darwin") db.exec("PRAGMA fullfsync = ON");
      if (
        statement(db, "PRAGMA synchronous").get()?.["synchronous"] !== 2n ||
        (process.platform === "darwin" &&
          statement(db, "PRAGMA fullfsync").get()?.["fullfsync"] !== 1n)
      ) {
        fail("migration_failed");
      }
    }
    await snapshot.check();
    await input.check();
    try {
      withinTransaction(db, "BEGIN IMMEDIATE", () => {
        checkEqual(readLegacy(db, input, role), original);
        replaceInitializationSchema(db, role);
        insertMigration(db, record);
        if (related) insertMigration(db, related);
        if (role === "projection" && original.kind === "applied") {
          if (input.intent === null) fail("migration_failed");
          insertInitialObservation(db, input.intent);
        }
        if (schemaVersion(db, role) !== SCHEMA_VERSION) fail("migration_failed");
        checkEqual(readState(db, input, role), original);
        checkEqual(readMigrations(db, role, input)[role], record);
        checkIntegrity(db);
      });
    } catch (cause) {
      if (!db.isTransaction && schemaVersion(db, role) === 1) {
        withinTransaction(db, "BEGIN", () => checkEqual(readLegacy(db, input, role), original));
      }
      throw cause;
    }
  });
}

async function verifyMigratedFile(
  input: MigrationInput,
  record: MigrationRecord,
  backup: BackupSnapshot<InitialState>,
) {
  if (input[record.role].identity === null) fail("migration_failed");
  await withDatabase(input.sqlite, input.paths, input[record.role], true, (db) =>
    withinTransaction(db, "BEGIN", () => {
      if (schemaVersion(db, record.role) !== SCHEMA_VERSION) fail("migration_failed");
      checkEqual(readMigrations(db, record.role, input)[record.role], record);
      checkEqual(readState(db, input, record.role), backup.state);
    }),
  );
}

async function verifyCurrentBackup(input: MigrationInput, record: MigrationRecord) {
  const backup = await reopenBackup(input, record);
  await verifyMigratedFile(input, record, backup);
  return backup;
}

async function writeProjectionPlan(
  input: MigrationInput,
  queue: MigrationRecord,
  snapshot: BackupSnapshot<InitialState>,
  plan: MigrationRecord,
  expected: MigrationRecord | null,
): Promise<void> {
  if (input.queue.identity === null) fail("migration_failed");
  await withDatabase(input.sqlite, input.paths, input.queue, false, async (db, checkFile) => {
    await checkFile();
    await snapshot.check();
    await input.check();
    configureInitializationDb(db, "queue");
    await input.check();
    withinTransaction(db, "BEGIN IMMEDIATE", () => {
      if (schemaVersion(db, "queue") !== SCHEMA_VERSION) fail("migration_failed");
      const migrations = readMigrations(db, "queue", input);
      checkEqual(migrations.queue, queue);
      checkEqual(migrations.projection, expected);
      if (expected === null) {
        insertMigration(db, plan);
      } else {
        const updated = db
          .prepare(
            "UPDATE schema_migrations SET status = 'applied' WHERE role = 'projection' AND status = 'planned'",
          )
          .run();
        if (updated.changes !== 1) fail("migration_failed");
      }
      checkEqual(readMigrations(db, "queue", input).projection, plan);
    });
  });
}

async function executeMigration(input: MigrationInput): Promise<void> {
  await input.check();
  const queue = await probe(input, "queue");
  const projection = await probe(input, "projection");
  await input.check();
  const proof = projection.version === 2 ? projection.projection : null;

  if (queue.version === 0) {
    if (projection.version === 1 || proof) fail("migration_failed");
    return;
  }

  let queueRecord: MigrationRecord | null;
  let plan: MigrationRecord | null;
  if (queue.version === 1) {
    if (projection.version === 2 && !proof) fail("migration_failed");
    const restored = proof ? await verifyCurrentBackup(input, proof) : null;
    const backup = await createBackup(input, "queue");
    await restored?.check();
    queueRecord = newRecord(input, "queue", backup.backup, "applied");
    await replaceLegacy(input, queue.state, backup, queueRecord, proof ?? undefined);
    plan = proof;
  } else {
    queueRecord = queue.queue;
    plan = queue.projection;
  }

  if (projection.version === 0) {
    if (plan?.status === "planned") fail("migration_failed");
    return;
  }
  if (projection.version === 2) {
    if (proof) checkEqual(proof, plan ? { ...plan, status: "applied" } : null);
    if (plan?.status !== "planned") return;
    if (!proof || !queueRecord) fail("migration_failed");
    await verifyCurrentBackup(input, queueRecord);
    const backup = await verifyCurrentBackup(input, proof);
    await writeProjectionPlan(input, queueRecord, backup, proof, plan);
    return;
  }

  if (!queueRecord) fail("migration_failed");
  await verifyCurrentBackup(input, queueRecord);
  const snapshot = plan ? await reopenBackup(input, plan) : await createBackup(input, "projection");
  checkEqual(snapshot.state, projection.state);
  if (!plan) {
    plan = newRecord(input, "projection", snapshot.backup, "planned");
    await writeProjectionPlan(input, queueRecord, snapshot, plan, null);
  }
  const applied = { ...plan, status: "applied" } as const;
  await replaceLegacy(input, projection.state, snapshot, applied);
  if (plan.status === "planned") {
    await verifyMigratedFile(input, applied, snapshot);
    await writeProjectionPlan(input, queueRecord, snapshot, applied, plan);
  }
}

/** Advance a verified initialization store set under its existing writer lease. */
export async function migrateInitialization(input: MigrationInput): Promise<void> {
  try {
    await executeMigration(input);
  } catch {
    fail("migration_failed");
  }
}
