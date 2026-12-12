import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { copyFile, lstat, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openWorkflowDatabase, type SqliteModule } from "../../src/workflow/sqlite.js";
import {
  configureInitializationDb,
  LEGACY_SCHEMAS,
  schemaVersion,
} from "../../src/workflow/storage/store-schema.js";
import { guardMigrationFiles } from "../../src/workflow/storage/control-migration.js";
import {
  observeDatabase,
  observePaths,
  withDatabase,
} from "../../src/workflow/storage/store-files.js";
import { fileIdentity } from "../../src/workflow/storage/store-writer-lease.js";
import { upgradeControlQueue } from "../../src/workflow/storage/work-store-session.js";
import {
  commitWork,
  findWorkSubmission,
  linkWorkSubmission,
  readWorkStore,
  recoverWorkStore,
} from "../../src/workflow/storage/work-store.js";
import { receiptDigest } from "../../src/workflow/storage/work-receipts.js";
import {
  database,
  now,
  original,
  newWork,
  projectId,
  sqlite,
  storeSetId,
  workStore,
} from "./helpers/control-store.js";
import { mustOk } from "./domain/helpers/fixtures.js";

type Store = Awaited<ReturnType<typeof workStore>>;
const alias = { ...original, submissionId: "variant" };
const conflict = { ...alias, submitterId: "second" };
const upgraded = { ok: true, value: { kind: "upgraded", version: 3 } };
const current = { ok: true, value: { kind: "current", version: 3 } };
const failed = { ok: false };
const migrate = (s: Store, engine: SqliteModule = sqlite) => upgradeControlQueue(engine, s.options);
const version = (s: Store) =>
  database(s.queue, (db) => db.prepare("PRAGMA user_version").get()?.["user_version"]);
const backups = async (s: Store) =>
  (await readdir(s.runtime)).filter((n) => n.startsWith("migration-queue-")).sort();
function proof(s: Store) {
  return database(s.queue, (db) =>
    db
      .prepare(
        `SELECT role, from_version, to_version, backup_name, backup_sha256,
      project_id, store_set_id, migrated_at, status FROM schema_migrations WHERE role='queue' AND from_version=2`,
      )
      .get(),
  );
}
function backupPath(s: Store) {
  const name = proof(s)?.["backup_name"];
  if (typeof name !== "string") throw new Error("missing proof");
  return join(s.runtime, name, "snapshot.sqlite");
}
function change(s: Store, statement: string) {
  database(s.queue, (db) => db.exec(statement), false);
}
async function populated(s: Store) {
  const w = await s.create();
  expect(mustOk(await linkWorkSubmission(sqlite, s.options, alias))?.kind).toBe("linked");
  expect(mustOk(await linkWorkSubmission(sqlite, s.options, conflict))?.kind).toBe("conflict");
  return { ...w, basis: await s.read() };
}

async function setAside(file: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(file + suffix)) await rename(file + suffix, file + ".previous" + suffix);
  }
}

async function earlierFormat(s: Store) {
  const log = await readFile(s.log);
  const identity = fileIdentity(await lstat(s.log, { bigint: true }));
  for (const role of ["queue", "projection"] as const) {
    await setAside(s[role]);
    database(
      s[role],
      (db) => {
        const schema = LEGACY_SCHEMAS[role];
        for (const ddl of Object.values(schema.tables)) db.exec(ddl);
        db.exec(`PRAGMA application_id=${schema.applicationId}; PRAGMA user_version=1`);
        if (role === "queue") {
          db.prepare(
            `INSERT INTO queue_meta (singleton, project_id, store_set_id, last_applied_event_id, last_applied_commit_id,
          last_applied_event_position, last_append_end, last_append_sha256, last_append_identity)
          VALUES(1, ?, ?, 'evt_start', 'cmt_start', 0, ?, ?, ?)`,
          ).run(
            projectId,
            storeSetId,
            log.length,
            createHash("sha256").update(log).digest("hex"),
            identity,
          );
        } else {
          db.prepare(
            `INSERT INTO projection_meta (singleton, schema_version, project_id, store_set_id,
          last_event_id, last_commit_id, last_event_position)
          VALUES(1,1,?,?,'evt_start','cmt_start',0)`,
          ).run(projectId, storeSetId);
        }
      },
      false,
    );
  }
}

describe("explicit control queue upgrade", () => {
  it("keeps the confirmed log, original receipt, aliases, conflicts and projection", async (context) => {
    const s = await workStore(context);
    const { basis, plan, planned, result } = await populated(s);
    const bytes = await readFile(s.log);
    const projection = await readFile(s.projection);
    expect(version(s)).toBe(2);
    expect(await backups(s)).toEqual([]);
    expect(await migrate(s)).toStrictEqual(upgraded);
    expect(version(s)).toBe(3);
    const record = proof(s);
    const backup = backupPath(s);
    expect(await backups(s)).toEqual([record?.["backup_name"]]);
    expect((await lstat(backup)).mode & 0o777).toBe(0o600);
    expect(record).toMatchObject({
      role: "queue",
      from_version: 2,
      to_version: 3,
      project_id: projectId,
      store_set_id: storeSetId,
      status: "applied",
      backup_sha256: createHash("sha256")
        .update(await readFile(backup))
        .digest("hex"),
    });
    const digest = database(backup, (db) => {
      expect(schemaVersion(db, "queue")).toBe(2);
      return receiptDigest(db);
    });
    expect(digest).toBeTruthy();
    expect(database(s.queue, receiptDigest)).toEqual(digest);
    expect(await readFile(s.log)).toEqual(bytes);
    expect(await readFile(s.projection)).toEqual(projection);
    expect(await s.read()).toEqual(basis);
    for (const input of [original, alias, conflict]) {
      expect(mustOk(await findWorkSubmission(sqlite, s.options, input))).toEqual({
        kind: input === conflict ? "conflict" : "exact",
        receipt: result.receipt,
      });
    }
    expect(await commitWork(sqlite, s.options, plan(basis))).toMatchObject({
      ok: false,
      error: "stale_work_base",
    });
    const newer = { ...alias, submissionId: "aaa" };
    expect(mustOk(await linkWorkSubmission(sqlite, s.options, newer))?.kind).toBe("linked");
    expect(await migrate(s)).toStrictEqual(current);
    mustOk(await commitWork(sqlite, s.options, plan(await s.read())));
    expect(await migrate(s)).toStrictEqual(current);
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).works).toStrictEqual([planned]);
    expect(proof(s)).toEqual(record);
    expect(await backups(s)).toEqual([record?.["backup_name"]]);
  });
  it("does not change a new initialization unless the upgrade was requested", async (context) => {
    const s = await workStore(context);
    mustOk(await recoverWorkStore(sqlite, s.options));
    expect(version(s)).toBe(2);
    expect(await migrate(s)).toStrictEqual(upgraded);
    expect(await migrate(s)).toStrictEqual(current);
    expect((await s.read()).works).toHaveLength(0);
    const { result } = await s.create();
    expect(result.receipt?.submissionId).toBe(original.submissionId);
    expect(await migrate(s)).toStrictEqual(current);
    database(s.queue, (db) => expect(() => schemaVersion(db, "queue")).toThrow());
  });

  it("retains the applied v1 queue and projection records across both upgrades", async (context) => {
    const s = await workStore(context);
    await earlierFormat(s);
    expect(await migrate(s)).toMatchObject(failed);
    expect(version(s)).toBe(1);
    expect(await backups(s)).toEqual([]);
    mustOk(await recoverWorkStore(sqlite, s.options));
    const readPrior = () =>
      database(s.queue, (db) =>
        db
          .prepare(
            `SELECT role, from_version, to_version, project_id,
       store_set_id, backup_name, backup_sha256, migrated_at, status
       FROM schema_migrations WHERE from_version=1 ORDER BY role`,
          )
          .all(),
      );
    const prior = readPrior();
    expect(prior).toHaveLength(2);
    await populated(s);
    expect(await migrate(s)).toStrictEqual(upgraded);
    expect(readPrior()).toStrictEqual(prior);
    expect(await migrate(s)).toStrictEqual(current);
    expect(await backups(s)).toHaveLength(2);
    change(s, "DELETE FROM schema_migrations WHERE from_version=1 AND role='projection'");
    expect(await migrate(s)).toMatchObject(failed);
    expect(await readWorkStore(sqlite, s.options)).toMatchObject(failed);
  });
  it("preserves null evidence of a step completed before assignment", async (context) => {
    const s = await workStore(context);
    database(
      s.queue,
      (db) =>
        db
          .prepare(
            `INSERT INTO schema_migrations(role, from_version, to_version, project_id,
      store_set_id,backup_name,backup_sha256,migrated_at,status) VALUES('queue',1,2,?,NULL,?,?,?,'applied')`,
          )
          .run(projectId, "migration-queue-" + crypto.randomUUID(), "f".repeat(64), now),
      false,
    );
    expect(await migrate(s)).toStrictEqual(upgraded);
    expect(
      database(
        s.queue,
        (db) =>
          db.prepare("SELECT store_set_id FROM schema_migrations WHERE from_version=1").get()?.[
            "store_set_id"
          ],
      ),
    ).toBeNull();
    expect(proof(s)?.["store_set_id"]).toBe(storeSetId);
    change(s, "DELETE FROM schema_migrations WHERE from_version=1");
    expect(await migrate(s)).toMatchObject(failed);
  });
  it("carries committed WAL-only rows into the snapshot and supports an offline restoration", async (context) => {
    const s = await workStore(context);
    const connection = openWorkflowDatabase(sqlite, s.queue);
    try {
      connection.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0");
      const before = await readFile(s.queue);
      await populated(s);
      expect((await lstat(s.queue + "-wal")).size).toBeGreaterThan(0);
      expect(await readFile(s.queue)).toEqual(before);
      expect(await migrate(s)).toStrictEqual(upgraded);
      expect(database(backupPath(s), receiptDigest)).toEqual(receiptDigest(connection));
    } finally {
      connection.close();
    }
    const previous = await s.read(),
      saved = backupPath(s);
    await setAside(s.queue);
    await copyFile(saved, s.queue);
    expect(version(s)).toBe(2);
    database(s.queue, (db) => configureInitializationDb(db, "queue"), false);
    expect(await s.read()).toEqual(previous);
    expect(mustOk(await findWorkSubmission(sqlite, s.options, conflict))?.kind).toBe("conflict");
    expect(await migrate(s)).toStrictEqual(upgraded);
    expect(await backups(s)).toHaveLength(2);
    expect(await s.read()).toEqual(previous);
  });
  it.for([2, 3])(
    "defers an unfinished format %i intent until ordinary recovery",
    async (v, context) => {
      const s = await workStore(context);
      if (v === 3) mustOk(await migrate(s));
      class Interrupted extends sqlite.DatabaseSync {
        override prepare(sql: string) {
          if (sql.includes("INSERT INTO works")) throw new Error("fixture projection interruption");
          return super.prepare(sql);
        }
      }
      const request = newWork(await s.read()).creation;
      expect(await commitWork({ DatabaseSync: Interrupted }, s.options, request)).toMatchObject(
        failed,
      );
      const before = await readFile(s.log);
      const pending = () =>
        database(s.queue, (db) =>
          db.prepare("SELECT commit_id,prepared_log FROM commit_intents").all(),
        );
      const waiting = pending();
      expect(waiting).toHaveLength(1);
      expect(await migrate(s)).toMatchObject({ ok: false, error: "pending_commit" });
      expect(pending()).toStrictEqual(waiting);
      expect(await readFile(s.log)).toEqual(before);
      expect(version(s)).toBe(v);
      expect(await backups(s)).toHaveLength(v - 2);
      const result = mustOk(await recoverWorkStore(sqlite, s.options));
      expect(result.kind).toBe("completed");
      expect(result.works).toHaveLength(1);
      expect(pending()).toEqual([]);
      expect(await migrate(s)).toStrictEqual(v === 2 ? upgraded : current);
      expect(await readFile(s.log)).toEqual(before);
      expect(mustOk(await findWorkSubmission(sqlite, s.options, original))).toMatchObject({
        kind: "exact",
        receipt: { commitId: request.commit.id },
      });
    },
  );

  it.for([
    "ddl",
    "before commit",
    "after commit",
    "reopen",
    "before activation",
    "after activation",
  ] as const)(
    "distinguishes the atomic schema update from activation across %s",
    async (point, context) => {
      const s = await workStore(context);
      const { basis, plan } = await populated(s);
      const before = await readFile(s.log);
      let armed = false,
        activating = false,
        hit = false,
        closed = false;
      class Interrupted extends sqlite.DatabaseSync {
        private readonly mainWriter: boolean;
        constructor(path: string, options?: { timeout?: number; readOnly?: boolean }) {
          if (point === "reopen" && closed && path === s.queue && options?.readOnly) {
            hit = true;
            throw new Error("fixture unavailable after close");
          }
          super(path, options);
          this.mainWriter = path === s.queue && !options?.readOnly;
        }
        override prepare(sql: string) {
          if (this.mainWriter && sql.startsWith("UPDATE schema_migrations SET status='applied'"))
            activating = true;
          return super.prepare(sql);
        }
        override exec(sql: string) {
          if (this.mainWriter && sql.startsWith("ALTER TABLE queue_meta ADD COLUMN")) armed = true;
          if (
            this.mainWriter &&
            ((armed && point === "before commit") ||
              (activating && point === "before activation")) &&
            sql === "COMMIT"
          ) {
            hit = true;
            throw new Error("fixture before commit");
          }
          super.exec(sql);
          if (
            armed &&
            ((point === "ddl" && sql === "DROP TABLE prior_migrations") ||
              ((point === "after commit" || (activating && point === "after activation")) &&
                this.mainWriter &&
                sql === "COMMIT"))
          ) {
            hit = true;
            throw new Error("fixture interruption");
          }
        }
        override close() {
          super.close();
          if (this.mainWriter && armed) closed = true;
        }
      }
      expect(await migrate(s, { DatabaseSync: Interrupted })).toMatchObject(failed);
      expect(hit).toBe(true);
      const changed = point !== "ddl" && point !== "before commit";
      expect(version(s)).toBe(changed ? 3 : 2);
      if (changed && point !== "after activation") {
        expect(proof(s)?.["status"]).toBe("planned");
        expect(await readWorkStore(sqlite, s.options)).toMatchObject(failed);
        expect(await recoverWorkStore(sqlite, s.options)).toMatchObject(failed);
        expect(await commitWork(sqlite, s.options, plan(basis))).toMatchObject({
          ok: false,
          error: "migration_failed",
        });
        expect(
          await linkWorkSubmission(sqlite, s.options, { ...alias, submissionId: "later" }),
        ).toMatchObject(failed);
        expect(proof(s)?.["status"]).toBe("planned");
      } else {
        if (changed) expect(proof(s)?.["status"]).toBe("applied");
        expect(await s.read()).toEqual(basis);
      }
      expect(await readFile(s.log)).toEqual(before);
      expect(await backups(s)).toHaveLength(1);
      expect(await migrate(s)).toStrictEqual(changed ? current : upgraded);
      expect(proof(s)?.["status"]).toBe("applied");
      expect(await s.read()).toEqual(basis);
      expect(await migrate(s)).toStrictEqual(current);
      expect(await backups(s)).toHaveLength(changed ? 1 : 2);
      mustOk(await commitWork(sqlite, s.options, plan(await s.read())));
    },
  );
  it("only opens read-only connections to revalidate an active format", async (context) => {
    const s = await workStore(context);
    await populated(s);
    mustOk(await migrate(s));
    let count = 0;
    class ReadOnly extends sqlite.DatabaseSync {
      constructor(path: string, options?: { timeout?: number; readOnly?: boolean }) {
        if (!options?.readOnly) throw new Error("unexpected writable database");
        super(path, options);
        if (path === s.queue) count++;
      }
    }
    expect(await migrate(s, { DatabaseSync: ReadOnly })).toStrictEqual(current);
    expect(count).toBeGreaterThanOrEqual(2);
  });
  it.for(["extra receipt", "new key", "missing backup"] as const)(
    "refuses a pending upgrade with %s",
    async (action, context) => {
      const s = await workStore(context);
      await populated(s);
      mustOk(await migrate(s));
      if (action === "extra receipt")
        mustOk(await linkWorkSubmission(sqlite, s.options, { ...alias, submissionId: "later" }));
      if (action === "new key")
        change(
          s,
          `INSERT INTO control_keys(key_id,holder_label,algorithm,key_version,secret_ref,issued_at) VALUES('test','test','HMAC-SHA-256',1,'unused','${now}')`,
        );
      if (action === "missing backup") await rename(backupPath(s), backupPath(s) + ".missing");
      change(s, "UPDATE schema_migrations SET status='planned' WHERE from_version=2");
      expect(await migrate(s)).toMatchObject(failed);
      expect(proof(s)?.["status"]).toBe("planned");
      expect(await recoverWorkStore(sqlite, s.options)).toMatchObject(failed);
    },
  );
  it("detects a modified snapshot before changing the database", async (context) => {
    const s = await workStore(context);
    const { basis } = await populated(s);
    let hit = false;
    class Tampered extends sqlite.DatabaseSync {
      override exec(sql: string) {
        super.exec(sql);
        if (sql === "PRAGMA synchronous = FULL" && !hit) {
          const dir = readdirSync(s.runtime).find((name) => name.startsWith("migration-queue-"));
          if (!dir) return;
          writeFileSync(join(s.runtime, dir, "snapshot.sqlite"), "broken");
          hit = true;
        }
      }
    }
    expect(await migrate(s, { DatabaseSync: Tampered })).toMatchObject({
      error: "migration_failed",
    });
    expect(hit).toBe(true);
    expect(version(s)).toBe(2);
    expect(await s.read()).toEqual(basis);
    expect(await migrate(s)).toStrictEqual(upgraded);
  });
  it.for(["-wal", "-shm"])(
    "holds the upgrade when an open auxiliary %s is replaced",
    async (suffix, context) => {
      const s = await workStore(context);
      await populated(s);
      const name = s.queue + suffix;
      let hit = false;
      class Replaced extends sqlite.DatabaseSync {
        override exec(sql: string) {
          super.exec(sql);
          if (sql === "PRAGMA synchronous = FULL" && !hit) {
            renameSync(name, name + ".original");
            copyFileSync(name + ".original", name);
            hit = true;
          }
        }
      }
      expect(await migrate(s, { DatabaseSync: Replaced })).toMatchObject(failed);
      expect(hit).toBe(true);
      expect(version(s)).toBe(2);
    },
  );
  it.for(["-wal", "-shm"])(
    "rejects replacement of %s between the final read and connection close",
    async (suffix, context) => {
      const s = await workStore(context);
      const paths = await observePaths(s.options);
      const file = await observeDatabase(paths, s.queue);
      const guard = guardMigrationFiles(paths, file);
      let replaced = false;
      await expect(
        withDatabase(
          sqlite,
          paths,
          file,
          true,
          async (db) => {
            db.prepare("SELECT 1 FROM queue_meta").get();
            await guard();
            const name = s.queue + suffix;
            renameSync(name, name + ".original");
            copyFileSync(name + ".original", name);
            replaced = true;
          },
          guard,
        ),
      ).rejects.toThrow("unsafe_path");
      expect(replaced).toBe(true);
    },
  );
  it.for(["remove", "replace"] as const)(
    "rejects a %s of the recorded backup without reverting later work",
    async (action, context) => {
      const s = await workStore(context);
      const { plan } = await populated(s);
      mustOk(await migrate(s));
      mustOk(await commitWork(sqlite, s.options, plan(await s.read())));
      const currentBasis = await s.read();
      const path = backupPath(s);
      if (action === "remove") await rename(path, path + ".moved");
      else await writeFile(path, "invalid");
      expect(await migrate(s)).toMatchObject(failed);
      expect(await s.read()).toEqual(currentBasis);
      expect(version(s)).toBe(3);
      expect(await backups(s)).toHaveLength(1);
    },
  );
  it.for(["work_receipts", "work_submission_aliases", "work_submission_conflicts"])(
    "detects an old row missing from %s even if the live receipt digest was updated",
    async (table, context) => {
      const s = await workStore(context);
      await populated(s);
      mustOk(await migrate(s));
      database(
        s.queue,
        (db) => {
          if (table === "work_receipts") {
            db.exec("DELETE FROM work_submission_conflicts; DELETE FROM work_submission_aliases");
          }
          expect(db.prepare(`DELETE FROM ${table}`).run().changes).toBe(1);
          db.prepare("UPDATE queue_meta SET receipt_sha256=?").run(receiptDigest(db));
        },
        false,
      );
      expect(await migrate(s)).toMatchObject({ error: "migration_failed" });
      expect(await backups(s)).toHaveLength(1);
      expect(version(s)).toBe(3);
    },
  );
  it("detects changes to non-key fields even if the receipt digest was updated", async (context) => {
    const s = await workStore(context);
    await populated(s);
    mustOk(await migrate(s));
    database(
      s.queue,
      (db) => {
        db.prepare("UPDATE work_submission_conflicts SET received_at=?").run(now);
        db.prepare("UPDATE queue_meta SET receipt_sha256=?").run(receiptDigest(db));
      },
      false,
    );
    expect(await migrate(s)).toMatchObject(failed);
  });

  it.for([
    "DELETE FROM schema_migrations",
    "UPDATE schema_migrations SET store_set_id=NULL",
    "UPDATE schema_migrations SET backup_sha256=upper(backup_sha256)",
    "UPDATE schema_migrations SET store_set_id='another'",
    "UPDATE schema_migrations SET project_id='prj_Stranger'",
    "UPDATE schema_migrations SET status='planned', store_set_id=NULL",
    "INSERT INTO control_keys(key_id,restore_key_id,holder_label,algorithm,key_version,secret_ref,issued_at) VALUES('old','old','test','HMAC-SHA-256',1,'unused','2026-12-12T00:00:00.000Z')",
    "UPDATE queue_meta SET control_sha256=printf('%064d',0)",
    "INSERT INTO control_submissions VALUES('trial','evt_A','replay','waiting')",
    "PRAGMA foreign_keys=OFF; INSERT INTO control_nonces VALUES('absent','used','ctl_Sample','bad')",
    "DROP INDEX submission_delivery",
    "DROP TABLE control_nonce_windows",
    "PRAGMA user_version=4",
  ])("never uses an unverified or unsupported format 3 queue %#", async (sql, context) => {
    const s = await workStore(context);
    mustOk(await migrate(s));
    const bytes = await readFile(s.log);
    const request = newWork(await s.read()).creation;
    change(s, sql);
    expect(await commitWork(sqlite, s.options, request)).toMatchObject(failed);
    expect(await migrate(s)).toMatchObject(failed);
    expect(await recoverWorkStore(sqlite, s.options)).toMatchObject(failed);
    expect(await readWorkStore(sqlite, s.options)).toMatchObject(failed);
    expect(await readFile(s.log)).toEqual(bytes);
    expect(await backups(s)).toHaveLength(1);
  });
  it.for([
    "UPDATE queue_meta SET last_append_end=last_append_end-1",
    "UPDATE queue_meta SET last_applied_event_id='evt_Absent'",
    "UPDATE queue_meta SET disabled_reason='restored',disabled_at='now',restore_detected_at='now'",
    "CREATE TABLE unexpected (name TEXT)",
    "UPDATE work_receipts SET instruction='changed'",
    "UPDATE queue_meta SET store_set_id='different'",
    "PRAGMA application_id=0",
    "PRAGMA journal_mode=DELETE",
  ])("keeps an incompatible format 2 queue intact %#", async (sql, context) => {
    const s = await workStore(context);
    await s.create();
    const log = await readFile(s.log);
    change(s, sql);
    expect(await migrate(s)).toMatchObject(failed);
    expect(version(s)).toBe(2);
    expect(await readFile(s.log)).toEqual(log);
    expect(await backups(s)).toHaveLength(0);
  });
  it("does not run while moving stores or against a different project", async (context) => {
    const s = await workStore(context);
    expect(
      await upgradeControlQueue(sqlite, { ...s.options, setOperation: "incomplete" }),
    ).toMatchObject({ error: "set_operation_pending" });
    expect(
      await upgradeControlQueue(sqlite, { ...s.options, storeSetId: "different" }),
    ).toMatchObject(failed);
    expect(await backups(s)).toHaveLength(0);
    expect(version(s)).toBe(2);
  });
  it("requires ordinary repair of a lagging projection without changing the queue or event log", async (context) => {
    const s = await workStore(context);
    const old = s.projection + ".initial";
    await copyFile(s.projection, old);
    await s.create();
    const before = await readFile(s.log);
    await setAside(s.projection);
    await copyFile(old, s.projection);
    expect(await migrate(s)).toMatchObject({ error: "startup_required" });
    expect(version(s)).toBe(2);
    expect(await backups(s)).toHaveLength(0);
    expect(await readFile(s.log)).toEqual(before);
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).works).toHaveLength(1);
    expect(await migrate(s)).toStrictEqual(upgraded);
  });
  it("stops at the writer lease during a concurrent Work append", async (context) => {
    const s = await workStore(context);
    let concurrent;
    const request = newWork(await s.read()).creation;
    mustOk(
      await commitWork(sqlite, s.options, request, {
        async write(file, bytes, offset) {
          concurrent = await migrate(s);
          return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
        },
        sync: (file) => file.sync(),
      }),
    );
    expect(concurrent).toMatchObject({ error: "writer_busy" });
    expect(await backups(s)).toHaveLength(0);
    expect(version(s)).toBe(2);
    expect(await migrate(s)).toStrictEqual(upgraded);
  });
  it("constrains a consumed nonce to one accepted submission and keeps replay delivery separate", async (context) => {
    const s = await workStore(context);
    mustOk(await migrate(s));
    database(
      s.queue,
      (db) => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const add = db.prepare(
            "INSERT INTO control_submissions(submission_id,event_id,kind,delivery) VALUES (?,?,?,?)",
          );
          add.run("first", "evt_A", "original", "waiting");
          add.run("next", "evt_B", "replay", "published");
          expect(() => add.run("first", "evt_C", "replay", "waiting")).toThrow();
          expect(() => add.run("last", "evt_A", "replay", "waiting")).toThrow();
          expect(() => add.run("a", "evt_C", "other", "waiting")).toThrow();
          expect(() => add.run("b", "evt_D", "replay", "unknown")).toThrow();
          expect(() => add.run("bad/path", "evt_E", "replay", "waiting")).toThrow();
          expect(() => add.run("c", "evt_E1/", "replay", "waiting")).toThrow();
          db.prepare(
            `INSERT INTO control_keys (key_id,holder_label,algorithm,key_version,secret_ref,issued_at)
                    VALUES('Example','test','HMAC-SHA-256',1,'unused',?)`,
          ).run(now);
          const record = db.prepare(
            "INSERT INTO control_nonce_windows(key_id, nonce, acceptance_id,kind,retain_through_ms) VALUES('Example',?,?,?,?)",
          );
          expect(() => record.run("N", "evt_A", "original", 1234)).toThrow();
          const consume = db.prepare(
            "INSERT INTO control_nonces(key_id,nonce,request_id,consumed_at) VALUES('Example',?,'ctl_Example',?)",
          );
          consume.run("N", now);
          expect(() => record.run("N", "evt_B", "replay", 1234)).toThrow();
          expect(() => record.run("N", "evt_B", "original", 1234)).toThrow();
          expect(() => record.run("N", "evt_A", "original", 2n ** 53n)).toThrow();
          record.run("N", "evt_A", "original", 1234);
          consume.run("Z", now);
          expect(() => record.run("Z", "evt_A", "original", 1234)).toThrow();
          expect(() =>
            db.exec("DELETE FROM control_submissions WHERE submission_id='first'"),
          ).toThrow();
          expect(() => db.exec("DELETE FROM control_nonces WHERE nonce='N'")).toThrow();
          expect(db.prepare("PRAGMA foreign_key_check").get()).toBeUndefined();
        } finally {
          db.exec("ROLLBACK");
        }
      },
      false,
    );
    expect(await migrate(s)).toStrictEqual(current);
  });
});
