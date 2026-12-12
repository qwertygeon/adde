import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  canonicalJson,
  createWork,
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type Result,
} from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase, type SqliteModule } from "../../src/workflow/sqlite.js";
import { withEventLogWriter } from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit } from "../../src/workflow/storage/event-log.js";
import {
  checkDatabase,
  inspectDatabase,
  type StoreInitializationOptions,
} from "../../src/workflow/storage/store-files.js";
import {
  readInitializationProjection,
  readInitializationQueue,
  type InitializationLogFailure,
  type InitialStoreIntent,
} from "../../src/workflow/storage/store-init-sqlite.js";
import {
  initializeStoreSet,
  resumeStoreSetInitialization,
} from "../../src/workflow/storage/store-initialization.js";
import { migrateInitialization } from "../../src/workflow/storage/store-migration.js";
import {
  createSchema,
  LEGACY_SCHEMAS,
  type InitializationDbRole,
} from "../../src/workflow/storage/store-schema.js";
import { fileIdentity, observeDirectory } from "../../src/workflow/storage/store-writer-lease.js";
import {
  commitWork,
  recoverWorkStore,
  readWorkStore,
} from "../../src/workflow/storage/work-store.js";
import { mustCommit, testDeps } from "./domain/helpers/fixtures.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";

const sqlite = await import("node:sqlite");
const maxSegmentBytes = 32_768;

function value<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`unexpected fixture result ${JSON.stringify(result.error)}`);
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function useDb<T>(path: string, read: boolean, work: (db: DatabaseSync) => T): T {
  const db = openWorkflowDatabase(sqlite, path, { readOnly: read });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function createOldSchema(db: DatabaseSync, role: InitializationDbRole): void {
  const schema = LEGACY_SCHEMAS[role];
  for (const table of Object.values(schema.tables)) db.exec(table);
  db.exec(`PRAGMA application_id = ${schema.applicationId}; PRAGMA user_version = 1;`);
}

async function fixture(context: TestContext) {
  const root = await realpath(openTestDirectory(context.onTestFinished));
  const options: StoreInitializationOptions = {
    configRoot: join(root, "config"),
    vaultRoot: join(root, "vault"),
    projectSlug: "migration",
    projectId: value(parseProjectId("prj_legacyStore")),
    maxSegmentBytes,
    maxAppendBytes: 4096,
    writeLimits: { maxLineBytes: 4096, maxCommitBytes: 4096, maxDepth: 16 },
  };
  const runtime = join(options.configRoot, "projects", options.projectSlug, "runtime", "workflow");
  const log = join(
    options.vaultRoot,
    "adde",
    "projects",
    options.projectSlug,
    "workflow",
    "events",
    "events-0001.jsonl",
  );
  await mkdir(runtime, { recursive: true });
  await mkdir(dirname(log), { recursive: true });
  const paths = {
    directory: await observeDirectory(runtime),
    queue: join(runtime, "queue.sqlite"),
    projection: join(runtime, "projection.sqlite"),
  };
  const event = {
    type: "store_set_initialized",
    schemaVersion: 1,
    id: value(parseEntityId("event", "evt_originalStore")),
    occurredAt: value(parseUtcInstant("2026-12-12T00:00:00.000Z")),
    projectId: options.projectId,
    actorSource: "adde_self",
    correlationId: "legacy-first-log",
    commit: { id: value(parseEntityId("commit", "cmt_originalStore")), index: 1, count: 1 },
    payload: { storeSetId: "store-before-migration-한글" },
  };
  const prepared = value(prepareEventCommit([event], options.projectId, options.writeLimits));
  const intent: InitialStoreIntent = {
    projectId: event.projectId,
    storeSetId: event.payload.storeSetId,
    eventId: event.id,
    commitId: event.commit.id,
    occurredAt: event.occurredAt,
    bytes: prepared.bytes,
  };
  return { options, paths, intent, event, log, runtime };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function insertPending(db: DatabaseSync, f: Fixture, failure: InitializationLogFailure | null) {
  const { intent } = f;
  db.prepare(
    "INSERT INTO queue_meta (singleton, project_id, store_set_id, last_append_end) VALUES (1, ?, ?, 0)",
  ).run(intent.projectId, intent.storeSetId);
  db.prepare(
    `INSERT INTO commit_intents (
       commit_id, singleton, event_id, events_json, mutations_json, preconditions_json,
       created_at, prepared_log, log_failure
     ) VALUES (?, 1, ?, ?, '{}', '{}', ?, ?, ?)`,
  ).run(
    intent.commitId,
    intent.eventId,
    value(canonicalJson([f.event])),
    intent.occurredAt,
    intent.bytes,
    failure,
  );
}

async function seedApplied(f: Fixture) {
  const { intent, log, paths } = f;
  await writeFile(log, intent.bytes);
  const identity = fileIdentity(await lstat(log, { bigint: true }));
  useDb(paths.queue, false, (db) => {
    createOldSchema(db, "queue");
    db.prepare(
      `INSERT INTO queue_meta (
         singleton, project_id, store_set_id, last_applied_event_id, last_applied_commit_id,
         last_applied_event_position, last_append_end, last_append_sha256, last_append_identity
       ) VALUES (1, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      intent.projectId,
      intent.storeSetId,
      intent.eventId,
      intent.commitId,
      intent.bytes.length,
      sha256(intent.bytes),
      identity,
    );
  });
  useDb(paths.projection, false, (db) => {
    createOldSchema(db, "projection");
    db.prepare(
      `INSERT INTO projection_meta (
         singleton, schema_version, project_id, store_set_id,
         last_event_id, last_event_position, last_commit_id
       ) VALUES (1, 1, ?, ?, ?, 0, ?)`,
    ).run(intent.projectId, intent.storeSetId, intent.eventId, intent.commitId);
  });
}

interface DbFault {
  beforeExec?(file: string, sql: string): void;
  beforePrepare?(file: string, sql: string): void;
}

function instrument(fault: DbFault): SqliteModule {
  class TestDatabase extends sqlite.DatabaseSync {
    constructor(
      private readonly path: string,
      options?: { timeout?: number; readOnly?: boolean },
    ) {
      super(path, options);
    }

    override exec(sql: string) {
      fault.beforeExec?.(this.path, sql);
      return super.exec(sql);
    }

    override prepare(sql: string) {
      fault.beforePrepare?.(this.path, sql);
      return super.prepare(sql);
    }
  }
  return { DatabaseSync: TestDatabase };
}

async function migrate(
  f: Fixture,
  module: SqliteModule = sqlite,
  intent: InitialStoreIntent | null = f.intent,
) {
  const queue = await inspectDatabase(f.paths, f.paths.queue);
  const projection = await inspectDatabase(f.paths, f.paths.projection);
  await migrateInitialization({
    sqlite: module,
    paths: f.paths,
    queue,
    projection,
    projectId: f.options.projectId,
    intent,
    maxSegmentBytes,
    async check() {
      await checkDatabase(f.paths, queue);
      await checkDatabase(f.paths, projection);
    },
  });
}

function records(path: string) {
  return useDb(path, true, (db) =>
    db
      .prepare(
        `SELECT from_version, to_version, role, project_id, store_set_id,
       backup_name, backup_sha256, migrated_at, status FROM schema_migrations ORDER BY role`,
      )
      .all(),
  );
}

function version(path: string) {
  return useDb(path, true, (db) => db.prepare("PRAGMA user_version").get()?.["user_version"]);
}

function record(path: string, role: InitializationDbRole) {
  const row = records(path).find((item) => item["role"] === role);
  if (!row) throw new Error("missing migration record");
  const name = row["backup_name"];
  const digest = row["backup_sha256"];
  if (typeof name !== "string" || typeof digest !== "string") throw new Error("invalid record");
  return { row, name, digest };
}

function backupPath(f: Fixture, role: InitializationDbRole): string {
  return join(f.runtime, record(f.paths.queue, role).name, "snapshot.sqlite");
}

function observations(path: string) {
  return useDb(path, true, (db) =>
    db
      .prepare(
        `SELECT event_id, event_type, project_id, event_position, occurred_at
       FROM event_observations ORDER BY event_position`,
      )
      .all(),
  );
}

function stopProjection(f: Fixture) {
  return instrument({
    beforeExec(path, sql) {
      if (path === f.paths.projection && sql === "DROP TABLE old_projection_meta") {
        throw new Error("fixture interruption during projection schema replacement");
      }
    },
  });
}

async function backupNames(f: Fixture) {
  return (await readdir(f.runtime)).filter((name) => name.startsWith("migration-")).sort();
}

describe("initialization store migration", () => {
  it("pins the v1 DDL to the SQL written by the previous release", () => {
    expect(LEGACY_SCHEMAS.queue.applicationId).toBe(0x41444451);
    expect(LEGACY_SCHEMAS.projection.applicationId).toBe(0x41444450);
    expect(sha256(LEGACY_SCHEMAS.queue.tables.commit_intents)).toBe(
      "adce2ccf77009de586d9389557bd1ed976fddae1f0b7bbbdba792e507ffea1d9",
    );
    expect(sha256(LEGACY_SCHEMAS.queue.tables.queue_meta)).toBe(
      "e71aa6c146206098e3ac34a5f71ec3092cd1a7dceffed1ab106c97ae856bec80",
    );
    expect(sha256(LEGACY_SCHEMAS.projection.tables.projection_meta)).toBe(
      "faa52b2e2e6d2f40b60c9e0db5100724a3af0312471462975e40e63379fd3e9f",
    );
  });

  it("retains the applied anchor and adds the verified first observation once", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    const oldQueue = useDb(f.paths.queue, true, (db) =>
      readInitializationQueue(db, maxSegmentBytes),
    );
    const oldProjection = useDb(f.paths.projection, true, readInitializationProjection);
    const log = await readFile(f.log);

    await migrate(f);
    expect(version(f.paths.queue)).toBe(2);
    expect(version(f.paths.projection)).toBe(2);
    expect(
      useDb(f.paths.queue, true, (db) => readInitializationQueue(db, maxSegmentBytes)),
    ).toEqual(oldQueue);
    expect(useDb(f.paths.projection, true, readInitializationProjection)).toEqual(oldProjection);
    expect(observations(f.paths.projection)).toEqual([
      {
        event_id: f.intent.eventId,
        event_type: "store_set_initialized",
        project_id: f.intent.projectId,
        event_position: 0,
        occurred_at: f.intent.occurredAt,
      },
    ]);
    expect(await readFile(f.log)).toEqual(log);
    for (const role of ["queue", "projection"] as const) {
      const migration = record(f.paths.queue, role);
      const backup = backupPath(f, role);
      expect(migration.row).toMatchObject({
        from_version: 1,
        to_version: 2,
        project_id: f.intent.projectId,
        store_set_id: f.intent.storeSetId,
        status: "applied",
      });
      expect(parseUtcInstant(String(migration.row["migrated_at"])).ok).toBe(true);
      expect(sha256(await readFile(backup))).toBe(migration.digest);
      expect((await lstat(backup)).mode & 0o777).toBe(0o600);
      expect((await lstat(dirname(backup))).mode & 0o777).toBe(0o700);
      expect(version(backup)).toBe(1);
      expect(useDb(backup, true, (db) => db.prepare("PRAGMA integrity_check").get())).toEqual({
        integrity_check: "ok",
      });
    }
    expect(record(f.paths.projection, "projection").row).toEqual(
      record(f.paths.queue, "projection").row,
    );
    const originalRecords = records(f.paths.queue);
    const originalBackups = await backupNames(f);
    await migrate(
      f,
      instrument({
        beforeExec(_path, sql) {
          if (sql === "BEGIN IMMEDIATE") throw new Error("unexpected SQLite write");
        },
      }),
    );
    expect(records(f.paths.queue)).toEqual(originalRecords);
    expect(await backupNames(f)).toEqual(originalBackups);
  });

  it.for(["log_unflushable", "log_io_uncertain"] as const)(
    "includes uncheckpointed WAL data and preserves %s with zero observations",
    async (failure, context) => {
      const f = await fixture(context);
      useDb(f.paths.queue, false, (db) => createOldSchema(db, "queue"));
      useDb(f.paths.projection, false, (db) => createOldSchema(db, "projection"));
      const writer = openWorkflowDatabase(sqlite, f.paths.queue);
      try {
        writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        const oldMain = await readFile(f.paths.queue);
        insertPending(writer, f, failure);
        expect((await lstat(f.paths.queue + "-wal")).size).toBeGreaterThan(0);
        expect(await readFile(f.paths.queue)).toEqual(oldMain);
        if (process.platform === "darwin") {
          expect(await resumeStoreSetInitialization(sqlite, f.options)).toEqual({
            ok: false,
            error: failure,
          });
        } else {
          await migrate(f);
        }
      } finally {
        writer.close();
      }
      const expected = {
        kind: "pending",
        intent: { ...f.intent, bytes: new Uint8Array(f.intent.bytes) },
        failure,
      };
      const pending = (path: string) =>
        useDb(path, true, (db) => readInitializationQueue(db, maxSegmentBytes));
      expect(pending(f.paths.queue)).toEqual(expected);
      expect(pending(backupPath(f, "queue"))).toEqual(expected);
      expect(observations(f.paths.projection)).toEqual([]);
      await expect(readFile(f.log)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("resumes a failed projection transaction from the existing plan and old backup", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    const projection = await inspectDatabase(f.paths, f.paths.projection);
    await expect(migrate(f, stopProjection(f))).rejects.toMatchObject({ code: "migration_failed" });
    expect(version(f.paths.queue)).toBe(2);
    expect(version(f.paths.projection)).toBe(1);
    expect(useDb(f.paths.projection, true, readInitializationProjection)).toMatchObject({
      kind: "applied",
      eventId: f.intent.eventId,
      position: 0,
    });
    expect(await inspectDatabase(f.paths, f.paths.projection)).toEqual(projection);
    const { row: planned } = record(f.paths.queue, "projection");
    expect(planned["status"]).toBe("planned");
    const backups = await backupNames(f);
    await migrate(f);
    expect(record(f.paths.projection, "projection").row).toEqual({ ...planned, status: "applied" });
    expect(record(f.paths.queue, "projection").row).toEqual({ ...planned, status: "applied" });
    expect(await backupNames(f)).toEqual(backups);
  });

  it("completes a lost final queue update without rewriting the converted projection", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    const stop = instrument({
      beforePrepare(path, sql) {
        if (path === f.paths.queue && sql.startsWith("UPDATE schema_migrations SET status")) {
          throw new Error("fixture interruption before queue plan confirmation");
        }
      },
    });
    await expect(migrate(f, stop)).rejects.toMatchObject({ code: "migration_failed" });
    expect(record(f.paths.queue, "projection").row["status"]).toBe("planned");
    expect(record(f.paths.projection, "projection").row["status"]).toBe("applied");
    const before = await readFile(f.paths.projection);
    await migrate(
      f,
      instrument({
        beforeExec(path, sql) {
          if (path === f.paths.projection && sql === "BEGIN IMMEDIATE") {
            throw new Error("unexpected projection rewrite");
          }
        },
      }),
    );
    expect(record(f.paths.queue, "projection").row["status"]).toBe("applied");
    expect(await readFile(f.paths.projection)).toEqual(before);
  });

  it("leaves original data in v1 when the first SQLite backup fails", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    const originals = await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)]);
    const fault = instrument({
      beforePrepare(path, sql) {
        if (path === f.paths.queue && sql === "VACUUM INTO ?") {
          throw new Error("fixture backup failure");
        }
      },
    });
    await expect(migrate(f, fault)).rejects.toMatchObject({ code: "migration_failed" });
    expect(await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)])).toEqual(
      originals,
    );
    await migrate(f);
    expect(version(f.paths.queue)).toBe(2);
    expect(version(f.paths.projection)).toBe(2);
  });

  it("leaves both originals in v1 when backup-directory sync fails", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    const originals = await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)]);
    const directory = await open(f.runtime, "r");
    const prototype = Object.getPrototypeOf(directory) as FileHandle;
    await directory.close();
    const originalSync = prototype.sync;
    let attempts = 0;
    const sync = vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
      if (fileIdentity(await this.stat({ bigint: true })) === f.paths.directory.identity) {
        attempts += 1;
        throw new Error("fixture backup-directory sync failure");
      }
      await originalSync.call(this);
    });
    try {
      await expect(migrate(f)).rejects.toMatchObject({ code: "migration_failed" });
    } finally {
      sync.mockRestore();
    }
    expect(attempts).toBe(1);
    expect(await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)])).toEqual(
      originals,
    );
    await migrate(f);
    expect(version(f.paths.projection)).toBe(2);
  });

  it.for(["foreign application", "future version"] as const)(
    "checks both schemas before writing when the projection has a %s",
    async (kind, context) => {
      const f = await fixture(context);
      await seedApplied(f);
      useDb(f.paths.projection, false, (db) => {
        db.exec(
          kind === "foreign application" ? "PRAGMA application_id = 12" : "PRAGMA user_version = 3",
        );
      });
      const originals = await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)]);
      await expect(migrate(f)).rejects.toMatchObject({ code: "migration_failed" });
      expect(await backupNames(f)).toEqual([]);
      expect(await Promise.all([readFile(f.paths.queue), readFile(f.paths.projection)])).toEqual(
        originals,
      );
    },
  );

  it.for(["digest", "mode", "sidecar", "directory link"] as const)(
    "rejects a planned backup with altered %s",
    async (alteration, context) => {
      const f = await fixture(context);
      await seedApplied(f);
      await expect(migrate(f, stopProjection(f))).rejects.toMatchObject({
        code: "migration_failed",
      });
      const backup = backupPath(f, "projection");
      const { row: plan } = record(f.paths.queue, "projection");
      if (alteration === "digest") {
        const original = await readFile(backup);
        original[original.length - 1] = (original[original.length - 1] ?? 0) ^ 1;
        await writeFile(backup, original);
      } else if (alteration === "mode") {
        await chmod(backup, 0o644);
      } else if (alteration === "sidecar") {
        await writeFile(backup + "-journal", "untrusted sidecar");
      } else {
        const original = dirname(backup);
        const moved = join(f.runtime, "moved-backup");
        await rename(original, moved);
        await symlink(moved, original, "dir");
      }
      await expect(migrate(f)).rejects.toMatchObject({ code: "migration_failed" });
      expect(version(f.paths.projection)).toBe(1);
      expect(record(f.paths.queue, "projection").row).toEqual(plan);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "recovers a partially migrated set after an isolated administrator restores only its rejected file",
    async (context) => {
      const f = await fixture(context);
      await seedApplied(f);
      await expect(migrate(f, stopProjection(f))).rejects.toMatchObject({
        code: "migration_failed",
      });
      const backup = backupPath(f, "projection");
      const { row: plan, digest } = record(f.paths.queue, "projection");
      const corruption = Buffer.from("damaged SQLite header");
      await writeFile(f.paths.projection, corruption);
      await expect(migrate(f)).rejects.toMatchObject({ code: "migration_failed" });
      expect(await readFile(f.paths.projection)).toEqual(corruption);
      const queue = await readFile(f.paths.queue);
      const log = await readFile(f.log);
      expect(sha256(await readFile(backup))).toBe(digest);
      expect(version(backup)).toBe(1);

      // Simulate the approved, offline administrator action inside the test owner's tree.
      const quarantine = join(f.runtime, "quarantine");
      value(
        await withEventLogWriter(
          { ...f.options, storeSetId: f.intent.storeSetId },
          async (writer) => {
            value(await writer.checkScope());
            await mkdir(quarantine, { mode: 0o700 });
            await writeFile(f.paths.projection + "-wal", "untrusted SQLite sidecar");
            for (const suffix of ["", "-wal"]) {
              await rename(
                f.paths.projection + suffix,
                join(quarantine, "projection.sqlite" + suffix),
              );
            }
            await copyFile(backup, f.paths.projection, constants.COPYFILE_EXCL);
            for (const path of [f.paths.projection, quarantine, f.runtime]) {
              const handle = await open(path, "r");
              try {
                await handle.sync();
              } finally {
                await handle.close();
              }
            }
            value(await writer.checkScope());
          },
        ),
      );
      expect(version(f.paths.projection)).toBe(1);
      expect(useDb(f.paths.projection, true, readInitializationProjection)).toMatchObject({
        kind: "applied",
        eventId: f.intent.eventId,
      });
      expect(await readFile(f.paths.queue)).toEqual(queue);
      expect(await resumeStoreSetInitialization(sqlite, f.options)).toMatchObject({
        ok: true,
        value: { kind: "already_initialized", eventId: f.intent.eventId },
      });
      expect(record(f.paths.queue, "projection").row).toEqual({ ...plan, status: "applied" });
      expect(await readFile(f.log)).toEqual(log);
      expect(await readFile(join(quarantine, "projection.sqlite"))).toEqual(corruption);
      expect(await readFile(join(quarantine, "projection.sqlite-wal"), "utf8")).toBe(
        "untrusted SQLite sidecar",
      );
    },
  );

  it("uses the verified projection proof when the administrator restores the queue", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    await migrate(f);
    const projectionBefore = await readFile(f.paths.projection);
    const projectionRecord = record(f.paths.projection, "projection").row;
    const backup = backupPath(f, "queue");
    await rename(f.paths.queue, join(f.runtime, "queue.quarantine"));
    await copyFile(backup, f.paths.queue, constants.COPYFILE_EXCL);
    await migrate(f);
    expect(await readFile(f.paths.projection)).toEqual(projectionBefore);
    expect(record(f.paths.queue, "projection").row).toEqual(projectionRecord);
    expect(record(f.paths.queue, "queue").row["status"]).toBe("applied");
  });

  it("defers a v1 projection without a queue and a mixed set without projection evidence", async (context) => {
    const f = await fixture(context);
    useDb(f.paths.projection, false, (db) => createOldSchema(db, "projection"));
    await expect(migrate(f, sqlite, null)).rejects.toMatchObject({ code: "migration_failed" });
    await expect(lstat(f.paths.queue)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await backupNames(f)).toEqual([]);

    useDb(f.paths.queue, false, (db) => createOldSchema(db, "queue"));
    useDb(f.paths.projection, false, (db) => {
      db.exec("DROP TABLE projection_meta");
      createSchema(db, "projection");
    });
    await expect(migrate(f, sqlite, null)).rejects.toMatchObject({ code: "migration_failed" });
    expect(version(f.paths.queue)).toBe(1);
    expect(await backupNames(f)).toEqual([]);
  });

  it("migrates an empty v1 queue without inventing a store set or a missing projection", async (context) => {
    const f = await fixture(context);
    useDb(f.paths.queue, false, (db) => createOldSchema(db, "queue"));
    await migrate(f, sqlite, null);
    expect(record(f.paths.queue, "queue").row["store_set_id"]).toBeNull();
    expect(records(f.paths.queue)).toHaveLength(1);
    await expect(lstat(f.paths.projection)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains an applied migration in the queue when the projection has been rebuilt", async (context) => {
    const f = await fixture(context);
    useDb(f.paths.queue, false, (db) => createOldSchema(db, "queue"));
    useDb(f.paths.projection, false, (db) => createOldSchema(db, "projection"));
    await migrate(f, sqlite, null);
    const history = records(f.paths.queue);
    await rename(f.paths.projection, join(f.runtime, "projection.before-rebuild"));
    useDb(f.paths.projection, false, (db) => createSchema(db, "projection"));
    await migrate(f, sqlite, null);
    expect(records(f.paths.queue)).toEqual(history);
    expect(records(f.paths.projection)).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")(
    "migrates through startup and preserves its initialized result",
    async (context) => {
      const f = await fixture(context);
      await seedApplied(f);
      expect(await resumeStoreSetInitialization(sqlite, f.options)).toMatchObject({
        ok: true,
        value: { kind: "already_initialized", eventId: f.intent.eventId },
      });
      expect(version(f.paths.queue)).toBe(2);
      expect(version(f.paths.projection)).toBe(2);
      expect(observations(f.paths.projection)).toHaveLength(1);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "blocks a normal write before migration, then preserves the first event while committing work",
    async (context) => {
      const f = await fixture(context);
      await seedApplied(f);
      const options = {
        ...f.options,
        storeSetId: f.intent.storeSetId,
        setOperation: "clear" as const,
      };
      const { commit, aggregate } = mustCommit(
        createWork(testDeps("Upgrade"), {
          kind: "create_work",
          projectId: options.projectId,
          source: { kind: "markdown", documentId: "note" },
          title: "manual",
          objective: "compare",
          correlationId: "migration",
          meta: {
            now: f.intent.occurredAt,
            actorSource: "human_local",
            actor: { kind: "user", id: "fixture" },
          },
        }),
      );
      const request = { basis: null, commit, expected: null };
      expect(await commitWork(sqlite, options, request)).toMatchObject({
        error: "startup_required",
      });
      expect(version(f.paths.queue)).toBe(1);
      expect(version(f.paths.projection)).toBe(1);
      const basis = value(await recoverWorkStore(sqlite, options));
      expect(basis.works).toEqual([]);
      const audit = records(f.paths.queue);
      expect(audit).toHaveLength(2);
      value(await commitWork(sqlite, options, { ...request, basis }));
      expect(value(await recoverWorkStore(sqlite, options)).works).toEqual([aggregate]);
      expect(value(await readWorkStore(sqlite, options)).works).toEqual([aggregate]);
      expect(observations(f.paths.projection)).toHaveLength(2);
      expect((await readFile(f.log)).subarray(0, f.intent.bytes.length)).toEqual(
        Buffer.from(f.intent.bytes),
      );
      expect(records(f.paths.queue)).toEqual(audit);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "resumes the original pending initialization at the verified log prefix",
    async (context) => {
      const f = await fixture(context);
      useDb(f.paths.queue, false, (db) => {
        createOldSchema(db, "queue");
        insertPending(db, f, null);
      });
      useDb(f.paths.projection, false, (db) => createOldSchema(db, "projection"));
      await writeFile(f.log, f.intent.bytes.subarray(0, 25));
      expect(await resumeStoreSetInitialization(sqlite, f.options)).toMatchObject({
        ok: true,
        value: { kind: "initialized", eventId: f.intent.eventId },
      });
      expect(await readFile(f.log)).toEqual(Buffer.from(f.intent.bytes));
      const backup = backupPath(f, "queue");
      expect(useDb(backup, true, (db) => readInitializationQueue(db, maxSegmentBytes))).toEqual({
        kind: "pending",
        intent: { ...f.intent, bytes: new Uint8Array(f.intent.bytes) },
        failure: null,
      });
      expect(observations(f.paths.projection)).toHaveLength(1);
    },
  );
});

describe("store entry guards", () => {
  it("keeps an empty migration restartable before recording the first intent", async (context) => {
    const f = await fixture(context);
    useDb(f.paths.queue, false, (db) => createOldSchema(db, "queue"));
    useDb(f.paths.projection, false, (db) => createOldSchema(db, "projection"));
    await expect(migrate(f, stopProjection(f), null)).rejects.toMatchObject({
      code: "migration_failed",
    });
    expect(record(f.paths.queue, "projection").row["status"]).toBe("planned");
    expect(await initializeStoreSet(sqlite, f.options, f.event)).toMatchObject({
      error: "startup_required",
    });
    expect(
      useDb(f.paths.queue, true, (db) => readInitializationQueue(db, maxSegmentBytes)),
    ).toEqual({ kind: "empty" });
    expect(value(await resumeStoreSetInitialization(sqlite, f.options))).toEqual({
      kind: "absent",
    });
    value(await initializeStoreSet(sqlite, f.options, f.event));
    const options = {
      ...f.options,
      storeSetId: f.intent.storeSetId,
      setOperation: "clear" as const,
    };
    expect(value(await recoverWorkStore(sqlite, options)).works).toEqual([]);
  });

  it("checks both completed migration records before opening an ordinary store", async (context) => {
    const f = await fixture(context);
    await seedApplied(f);
    await migrate(f);
    useDb(f.paths.projection, false, (db) =>
      db.prepare("UPDATE schema_migrations SET backup_sha256=?").run("0".repeat(64)),
    );
    const options = {
      ...f.options,
      storeSetId: f.intent.storeSetId,
      setOperation: "clear" as const,
    };
    expect(await recoverWorkStore(sqlite, options)).toMatchObject({ error: "migration_failed" });
    expect(await readWorkStore(sqlite, options)).toMatchObject({ error: "migration_failed" });
    expect(await readFile(f.log)).toEqual(Buffer.from(f.intent.bytes));
  });
});
