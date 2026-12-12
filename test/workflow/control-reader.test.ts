import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi, type TestContext } from "vitest";
import * as keyFile from "../../src/workflow/storage/control-key-file.js";
import * as files from "../../src/workflow/storage/store-files.js";
import { readMigrations } from "../../src/workflow/storage/store-migration-records.js";
import { verifyControlRequest } from "../../src/workflow/control/verify.js";
import { projectPaths } from "../../src/shared/paths.js";
import { parseProjectId } from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase, type SqliteModule } from "../../src/workflow/sqlite.js";
import {
  verifyStoredControlRequest,
  type StoredControlOptions,
} from "../../src/workflow/storage/control-reader.js";
import {
  CONTROL_QUEUE_SCHEMA,
  CONTROL_QUEUE_VERSION,
} from "../../src/workflow/storage/control-schema.js";
import {
  configureInitializationDb,
  createSchema,
  LEGACY_SCHEMAS,
  schemaVersion,
} from "../../src/workflow/storage/store-schema.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";
import { at, mustOk } from "./domain/helpers/fixtures.js";

const sqlite = await import("node:sqlite");
const projectId = mustOk(parseProjectId("prj_Reader"));
const storeSetId = "local-set";
const now = at("2026-12-12T00:00:00.000Z");
const past = at("2026-12-11T23:59:59.999Z");
const keyId = "Key_a";
const nonce = "unique_nonce_001";
const unavailable = { kind: "refused", reason: "unavailable" };
const enable = { op: "workflow.enable", target: undefined };

function signed(id: string, secret: Buffer, changes: Record<string, unknown> = {}) {
  const data = {
    v: 1,
    id: "ctl_One",
    op: "work.cancel",
    projectId,
    requestedAt: now,
    nonce,
    target: "wrk_A",
    ...changes,
  };
  const mac = createHmac("sha256", secret)
    .update(JSON.stringify(data, Object.keys(data).sort()))
    .digest("hex");
  return Buffer.from(JSON.stringify({ ...data, auth: { keyId: id, mac } }));
}

function dbAt<T>(path: string, use: (db: DatabaseSync) => T) {
  const db = openWorkflowDatabase(sqlite, path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function options(t: TestContext): StoredControlOptions {
  return {
    configRoot: realpathSync.native(openTestDirectory(t.onTestFinished)),
    projectSlug: "fixture",
    expectedRestore: null,
    projectId,
    storeSetId,
    mode: "ordinary",
    now,
  };
}

function fixture(t: TestContext, legacy = false) {
  const scope = options(t);
  const root = join(projectPaths(scope.configRoot, scope.projectSlug).runtimeDir, "workflow");
  const directory = join(root, "capability-keys");
  const queue = join(root, "queue.sqlite");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = <T>(use: (db: DatabaseSync) => T) => dbAt(queue, use);
  db((db) => {
    configureInitializationDb(db, "queue");
    if (legacy) {
      createSchema(db, "queue");
      return;
    }
    for (const ddl of Object.values(CONTROL_QUEUE_SCHEMA)) db.exec(ddl);
    db.exec(`PRAGMA application_id=${LEGACY_SCHEMAS.queue.applicationId};
       PRAGMA user_version=${CONTROL_QUEUE_VERSION}`);
    db.prepare(
      "INSERT INTO queue_meta(singleton,project_id,store_set_id,last_append_end) VALUES(1,?,?,64)",
    ).run(projectId, storeSetId);
  });
  const path = (id: string) => join(directory, id + ".key");
  function add(id: string, restore: string | null = null, issuedAt = now) {
    const secret = randomBytes(32);
    writeFileSync(path(id), secret, { mode: 0o600, flag: "wx" });
    db((db) =>
      db
        .prepare(
          `INSERT INTO control_keys
         (key_id, restore_key_id, holder_label, algorithm, key_version, secret_ref, issued_at)
         VALUES(?, ?, 'client', 'HMAC-SHA-256', 1, ?, ?)`,
        )
        .run(id, restore, path(id), issuedAt),
    );
    return (changes: Record<string, unknown> = {}) => signed(id, secret, changes);
  }
  const revoke = (id: string) =>
    db((db) =>
      db
        .prepare("UPDATE control_keys SET revoked_at=?, revocation_reason='fixture' WHERE key_id=?")
        .run(now, id),
    );
  let expectedRestore: StoredControlOptions["expectedRestore"] = null;
  const read = (
    bytes: Buffer,
    changes: Partial<StoredControlOptions> = {},
    module: SqliteModule = sqlite,
  ) => verifyStoredControlRequest(module, bytes, { ...scope, expectedRestore, ...changes });
  const execute = (sql: string) => db((db) => db.exec(sql));
  const restore = (fresh: string) => {
    const sign = add(fresh, fresh);
    expectedRestore = {
      projectId,
      storeSetId,
      freshKeyId: fresh,
      detectedAt: now,
      phase: "recovering",
    };
    db((db) =>
      db
        .prepare(
          `UPDATE queue_meta SET latest_restore_key_id=?, restore_detected_at=?,
      disabled_at=?, disabled_reason='restored'`,
        )
        .run(fresh, now, now),
    );
    return sign;
  };
  function complete() {
    if (expectedRestore) expectedRestore = { ...expectedRestore, phase: "completed" };
    execute(
      "UPDATE queue_meta SET restore_detected_at=NULL, disabled_at=NULL, disabled_reason=NULL",
    );
  }
  return { scope, root, directory, queue, db, path, add, read, execute, revoke, restore, complete };
}

describe.skipIf(process.platform !== "darwin")("stored control preflight", () => {
  it("reads one snapshot without saving a claim, usage or nonce", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const bytes = sign();
    const original = readFileSync(f.queue);
    const secret = readFileSync(f.path(keyId));
    const check = await f.read(bytes);
    expect(check).toMatchObject({
      kind: "claim_candidate",
      request: { op: "work.cancel", keyId, nonce },
    });
    expect(await f.read(bytes)).toEqual(check);
    expect(await f.read(sign({ op: "project.purge", target: undefined }))).toMatchObject({
      kind: "human_decision_required",
    });
    expect(await f.read(sign(enable), { mode: "held" })).toMatchObject({
      kind: "resume_candidate",
    });
    expect(readFileSync(f.queue).equals(original)).toBe(true);
    expect(readFileSync(f.path(keyId)).equals(secret)).toBe(true);
    const summary = JSON.stringify(check);
    expect(summary).not.toContain(f.root);
    expect(summary).not.toContain(secret.toString("hex"));
    expect(summary).not.toContain("secret");
    f.db((db) => {
      expect(
        db.prepare("SELECT last_verified_at FROM control_keys").get()?.["last_verified_at"],
      ).toBeNull();
      expect(db.prepare("SELECT 1 FROM control_nonces").get()).toBeUndefined();
      expect(() => schemaVersion(db, "queue")).toThrow("unsupported_schema");
    });
  });

  it("recognizes immediate revocation and a new committed nonce in WAL", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const other = f.add("Key_b");
    const db = openWorkflowDatabase(sqlite, f.queue);
    try {
      const bytes = sign();
      expect((await f.read(bytes)).kind).toBe("claim_candidate");
      db.prepare(
        "INSERT INTO control_nonces (key_id,nonce,request_id,consumed_at) VALUES(?,?,?,?)",
      ).run(keyId, nonce, "ctl_Prior", past);
      expect(await f.read(bytes)).toMatchObject({ kind: "refused", reason: "nonce_reused" });
      expect(await f.read(sign(enable), { mode: "held" })).toMatchObject({
        kind: "held",
        reason: "nonce_reused",
      });
      expect((await f.read(other())).kind).toBe("claim_candidate");
      db.prepare(
        "UPDATE control_keys SET revoked_at=?,revocation_reason='fixture' WHERE key_id=?",
      ).run(now, keyId);
      unlinkSync(f.path(keyId));
      expect(await f.read(bytes)).toMatchObject({ kind: "refused", reason: "revoked_key" });
    } finally {
      db.close();
    }
  });

  it("keeps a missing store closed for held work and reports an unreadable enable", async (t) => {
    const scope = options(t);
    const failOpen = vi.fn(() => {
      throw new Error("sensitive directory");
    });
    const driver = { DatabaseSync: failOpen };
    const bytes = signed(keyId, randomBytes(32));
    const hold = { ...scope, mode: "held" as const };
    expect(await verifyStoredControlRequest(driver, bytes, hold)).toEqual({
      kind: "held",
      reason: "project_held",
    });
    expect(await verifyStoredControlRequest(driver, Buffer.from("not json"), scope)).toMatchObject({
      kind: "refused",
      reason: "invalid_input",
    });
    expect(
      await verifyStoredControlRequest(driver, signed(keyId, randomBytes(32), enable), hold),
    ).toMatchObject({ kind: "held", reason: "store_unavailable" });
    expect(failOpen).not.toHaveBeenCalled();
    expect(existsSync(projectPaths(scope.configRoot, scope.projectSlug).root)).toBe(false);
  });
});

describe.skipIf(process.platform !== "darwin")("authority evidence rechecks", () => {
  it("does not take a malformed earlier issuance as proof of revocation", async (t) => {
    const f = fixture(t);
    f.add(keyId);
    const sign = f.restore("restored");
    f.revoke(keyId);
    f.execute("UPDATE control_keys SET issued_at='bad' WHERE key_id='Key_a'");
    expect(await f.read(sign(enable))).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
    f.complete();
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it.for(["-wal", "-shm"])("holds if an observed %s file is replaced", async (suffix, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    let switched = false;
    class Changed extends sqlite.DatabaseSync {
      override close() {
        super.close();
        const name = f.queue + suffix;
        renameSync(name, name + ".before");
        writeFileSync(name, readFileSync(name + ".before"), { flag: "wx", mode: 0o600 });
        switched = true;
      }
    }
    const result = await f.read(sign(), {}, { DatabaseSync: Changed });
    expect(switched).toBe(true);
    expect(result).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("rejects a queue exchanged just while the reader opens it", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const alternate = f.queue + ".other",
      original = f.queue + ".original";
    writeFileSync(alternate, readFileSync(f.queue), { mode: 0o600, flag: "wx" });
    f.revoke(keyId);
    let switched = false;
    class Returned extends sqlite.DatabaseSync {
      constructor(path: string, options?: { timeout?: number; readOnly?: boolean }) {
        renameSync(path, original);
        renameSync(alternate, path);
        try {
          super(path, options);
        } finally {
          renameSync(path, alternate);
          renameSync(original, path);
          switched = true;
        }
      }
    }
    expect((await f.read(sign(), {}, { DatabaseSync: Returned })).kind).toBe("held");
    expect(switched).toBe(true);
    expect(await f.read(sign())).toMatchObject({ kind: "refused", reason: "revoked_key" });
  });
});

describe.skipIf(process.platform !== "darwin")("inconsistent queue evidence", () => {
  it("checks there is only one queue identity, including after a bad import", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.execute(`PRAGMA ignore_check_constraints=ON;
      INSERT INTO queue_meta(singleton, project_id, store_set_id,last_append_end)
      VALUES (2, 'prj_Alt','other-set',0)`);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("requires a valid origin record even after the recovery key was retired", async (t) => {
    const f = fixture(t);
    f.restore("fresh");
    f.complete();
    const sign = f.add(keyId, "fresh");
    f.revoke("fresh");
    unlinkSync(f.path("fresh"));
    f.execute("UPDATE control_keys SET key_version = 0 WHERE key_id='fresh'");
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("refuses a control key whose issuance contradicts its restore binding", async (t) => {
    const f = fixture(t);
    f.restore("fresh");
    f.complete();
    const sign = f.add(keyId, "fresh", past);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("rechecks a selected queue when its connection is closed", async (t) => {
    const f = fixture(t);
    const old = f.add(keyId);
    const replacement = readFileSync(f.queue);
    class DuringClose extends sqlite.DatabaseSync {
      override close() {
        super.close();
        renameSync(f.queue, f.queue + ".previous");
        writeFileSync(f.queue, replacement, { flag: "wx", mode: 0o600 });
      }
    }
    expect(await f.read(old(), {}, { DatabaseSync: DuringClose })).toMatchObject({ kind: "held" });
  });
});

describe.skipIf(process.platform !== "darwin")("capability file boundary", () => {
  it("never authenticates an unknown key, a stale MAC or a changed file", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const bytes = sign();
    expect(await f.read(signed("Unknown", randomBytes(32)))).toMatchObject({
      kind: "refused",
      reason: "unknown_key",
    });
    expect(await f.read(signed(keyId, randomBytes(32)))).toMatchObject({
      kind: "refused",
      reason: "bad_mac",
    });
    expect((await f.read(bytes)).kind).toBe("claim_candidate");
    const replacement = randomBytes(32);
    writeFileSync(f.path(keyId), replacement);
    expect(await f.read(bytes)).toMatchObject({ kind: "refused", reason: "bad_mac" });
    expect((await f.read(signed(keyId, replacement))).kind).toBe("claim_candidate");
  });

  it.for([
    "missing",
    "short",
    "long",
    "wide",
    "setuid",
    "directory",
    "hard link",
    "link",
    "parent link",
    "parent mode",
    "wrong case",
  ])("refuses an unsafe key file: %s", async (kind, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const path = f.path(keyId);
    switch (kind) {
      case "missing":
        unlinkSync(path);
        break;
      case "short":
        writeFileSync(path, randomBytes(31));
        break;
      case "long":
        writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.of(0)]));
        break;
      case "wide":
        chmodSync(path, 0o640);
        break;
      case "setuid":
        chmodSync(path, 0o4600);
        break;
      case "directory":
        unlinkSync(path);
        mkdirSync(path);
        break;
      case "hard link":
        linkSync(path, path + ".copy");
        break;
      case "link":
        renameSync(path, path + ".copy");
        symlinkSync(path + ".copy", path);
        break;
      case "parent link":
        renameSync(f.directory, f.directory + ".other");
        symlinkSync(f.directory + ".other", f.directory);
        break;
      case "parent mode":
        chmodSync(f.directory, 0o750);
        break;
      case "wrong case":
        renameSync(path, path + ".other");
        renameSync(path + ".other", f.path(keyId.toLowerCase()));
        break;
    }
    const result = await f.read(sign());
    expect(result).toEqual({ ...unavailable, keyId, requestId: "ctl_One" });
    expect(await f.read(sign(enable), { mode: "held" })).toMatchObject({
      kind: "held",
      reason: "unavailable",
    });
    expect(JSON.stringify(result)).not.toContain(f.root);
  });

  it.for([
    "secret_ref = secret_ref || '/..'",
    "secret_ref = '../.env'",
    "algorithm = 'unrecognized'",
    "key_version = 2",
  ])("will not use arbitrary key metadata: %s", async (assignment, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.execute("UPDATE control_keys SET " + assignment);
    expect(await f.read(sign())).toMatchObject(unavailable);
  });

  it("does not follow another valid file named by the row", async (t) => {
    const f = fixture(t);
    f.add(keyId);
    const other = randomBytes(32);
    const path = join(f.scope.configRoot, "other.key");
    writeFileSync(path, other, { mode: 0o600 });
    f.db((db) => db.prepare("UPDATE control_keys SET secret_ref=?").run(path));
    expect(await f.read(signed(keyId, other))).toMatchObject(unavailable);
  });
});

describe.skipIf(process.platform !== "darwin")("known queue, short read-only snapshot", () => {
  it("keeps queue 2 intact until startup can migrate it", async (t) => {
    const f = fixture(t, true);
    const before = readFileSync(f.queue);
    expect(await f.read(signed(keyId, randomBytes(32)))).toMatchObject({ kind: "held" });
    expect(readFileSync(f.queue).equals(before)).toBe(true);
    expect(f.db((db) => schemaVersion(db, "queue"))).toBe(2);
  });

  it.for([
    "PRAGMA user_version=4",
    "PRAGMA application_id=9999",
    "DROP INDEX active_keys",
    "DROP TABLE control_nonces",
    "CREATE TABLE unexpected(x TEXT) STRICT",
    "ALTER TABLE control_keys ADD COLUMN extra TEXT",
  ])("requires exact queue DDL: %s", async (sql, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.execute(sql);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_unavailable" });
  });

  it.for([
    "DELETE FROM queue_meta",
    "UPDATE queue_meta SET project_id='prj_Else'",
    "UPDATE queue_meta SET store_set_id='other'",
    "INSERT INTO schema_migrations VALUES ('queue',2,3,'prj_Reader','local-set','x','x','x','planned')",
    "INSERT INTO schema_migrations VALUES ('queue',2,3,'prj_Else','local-set','x','x','x','applied')",
  ])("does not write a refusal to a mismatched queue: %s", async (sql, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.execute(sql);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
    expect(await f.read(sign(enable), { mode: "held" })).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  it("binds the configured project and never treats a second queue as the first", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    expect(await f.read(sign(), { storeSetId: "other" })).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
    expect(await f.read(sign(), { projectSlug: "../fixture" })).toMatchObject({ kind: "held" });
    expect(await f.read(sign(), { configRoot: "." })).toMatchObject({ kind: "held" });
    const other = mustOk(parseProjectId("prj_Other"));
    const failOpen = vi.fn(() => {
      throw new Error("exposed");
    });
    expect(await f.read(sign({ projectId: other }), {}, { DatabaseSync: failOpen })).toMatchObject({
      kind: "refused",
      reason: "invalid_project",
    });
    expect(failOpen).not.toHaveBeenCalled();
    expect(await f.read(sign({ projectId: other }), { projectId: other })).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  it("confines open failures and leaves held non-enables untouched", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const failOpen = vi.fn(() => {
      throw new Error("private database path");
    });
    const module = { DatabaseSync: failOpen };
    expect(await f.read(sign(), { mode: "held" }, module)).toEqual({
      kind: "held",
      reason: "project_held",
    });
    expect(failOpen).not.toHaveBeenCalled();
    expect(await f.read(sign(enable), { mode: "held" }, module)).toEqual({
      kind: "held",
      reason: "store_unavailable",
      requestId: "ctl_One",
      keyId,
    });
    expect(failOpen).toHaveBeenCalledTimes(1);
    expect(await f.read(sign(), {}, module)).toMatchObject({
      kind: "held",
      reason: "store_unavailable",
    });
    expect(failOpen).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(process.platform !== "darwin")("stored authority and restoration", () => {
  it("resolves a missing old key only by its revocation record", async (t) => {
    const f = fixture(t);
    const old = f.add(keyId);
    const fresh = f.restore("fresh");
    unlinkSync(f.path(keyId));
    const revoke = { op: "key.revoke", target: keyId };
    const mode = { mode: "held" as const };
    const noOpen = vi.fn(() => {
      throw new Error("unexpected open");
    });
    expect(await f.read(old())).toMatchObject({ kind: "refused", reason: "restore_key_required" });
    expect(await f.read(fresh(enable))).toMatchObject({
      kind: "refused",
      reason: "prior_keys_active",
    });
    expect(await f.read(fresh(enable), mode)).toMatchObject({
      kind: "held",
      reason: "prior_keys_active",
    });
    expect(await f.read(fresh(revoke), mode, { DatabaseSync: noOpen })).toEqual({
      kind: "held",
      reason: "project_held",
    });
    expect(noOpen).not.toHaveBeenCalled();
    expect(await f.read(fresh(revoke))).toMatchObject({ kind: "claim_candidate", request: revoke });
    expect(await f.read(fresh({ ...revoke, target: "fresh" }))).toMatchObject({
      kind: "refused",
      reason: "restore_key_in_use",
    });
    f.revoke(keyId);
    expect((await f.read(fresh(enable))).kind).toBe("claim_candidate");
    expect((await f.read(fresh(enable), mode)).kind).toBe("resume_candidate");
  });

  it("preserves the time floor across rotation and another restore with the same clock", async (t) => {
    const f = fixture(t);
    const original = f.restore("fresh");
    const rotated = f.add("rotated", "fresh");
    expect(await f.read(rotated({ op: "key.revoke", target: "other" }))).toMatchObject({
      kind: "refused",
      reason: "restore_key_required",
    });
    f.complete();
    f.revoke("fresh");
    unlinkSync(f.path("fresh"));
    expect(await f.read(original())).toMatchObject({ kind: "refused", reason: "revoked_key" });
    expect(await f.read(rotated({ requestedAt: past }))).toMatchObject({
      kind: "refused",
      reason: "predates_restore",
    });
    expect((await f.read(rotated())).kind).toBe("claim_candidate");
    const next = f.restore("later");
    expect(await f.read(rotated())).toMatchObject({
      kind: "refused",
      reason: "restore_key_required",
    });
    expect(await f.read(next(enable))).toMatchObject({
      kind: "refused",
      reason: "prior_keys_active",
    });
    f.revoke("rotated");
    expect((await f.read(next(enable))).kind).toBe("claim_candidate");
  });

  it("separates a requested disable from a held project", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.db((db) =>
      db.prepare("UPDATE queue_meta SET disabled_at=?,disabled_reason='requested'").run(now),
    );
    expect((await f.read(sign())).kind).toBe("claim_candidate");
    expect(await f.read(sign(), { mode: "held" })).toEqual({
      kind: "held",
      reason: "project_held",
    });
  });

  it.for([
    ["missing fresh row", "PRAGMA foreign_keys=OFF; DELETE FROM control_keys WHERE key_id='fresh'"],
    ["lost latest reference", "UPDATE queue_meta SET latest_restore_key_id=NULL"],
    ["lost detection instant", "UPDATE queue_meta SET restore_detected_at=NULL"],
    ["missing disable reason", "UPDATE queue_meta SET disabled_reason=NULL"],
    ["contradictory reason", "UPDATE queue_meta SET disabled_reason='requested'"],
    [
      "revoked recovery authority",
      `UPDATE control_keys SET revoked_at='${now}',revocation_reason='lost'`,
    ],
    ["no self-reference", "UPDATE control_keys SET restore_key_id=NULL"],
    ["wrong clock", `UPDATE control_keys SET issued_at='${past}'`],
    ["invalid timestamp", "UPDATE control_keys SET issued_at=printf('%024d',0)"],
    ["incomplete disable", "UPDATE queue_meta SET disabled_at=NULL"],
    ["truncated evidence", "UPDATE queue_meta SET restore_detected_at=printf('%080d',0)"],
    ["unknown reason", "UPDATE queue_meta SET disabled_reason='other'"],
  ] as const)("holds on contradictory restore evidence: %s", async ([, sql], t) => {
    const f = fixture(t);
    const fresh = f.restore("fresh");
    f.execute(sql);
    expect(await f.read(fresh(enable))).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  it("does not forget a restore after completion if the reference is cleared", async (t) => {
    const f = fixture(t);
    const sign = f.restore("fresh");
    f.complete();
    f.execute("UPDATE queue_meta SET latest_restore_key_id=NULL");
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("blocks completed restore evidence with prior unrevoked keys", async (t) => {
    const f = fixture(t);
    f.add(keyId);
    const sign = f.restore("fresh");
    f.complete();
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
    f.revoke(keyId);
    expect((await f.read(sign())).kind).toBe("claim_candidate");
  });

  it("requires actual evidence when checking an old key's revocation", async (t) => {
    const f = fixture(t);
    f.add(keyId);
    const sign = f.restore("fresh");
    f.revoke(keyId);
    f.execute("UPDATE control_keys SET revoked_at='bad' WHERE key_id='Key_a'");
    expect(await f.read(sign(enable))).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });
});

describe.skipIf(process.platform !== "darwin")("snapshot lifetime", () => {
  it("never trusts a queue replaced after a successful read", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const copy = readFileSync(f.queue);
    let closed = false;
    class Replaced extends sqlite.DatabaseSync {
      override exec(sql: string) {
        super.exec(sql);
        if (sql === "COMMIT") {
          renameSync(f.queue, f.queue + ".old");
          writeFileSync(f.queue, copy, { mode: 0o600, flag: "wx" });
        }
      }
      override close() {
        super.close();
        closed = true;
      }
    }
    expect(await f.read(sign(), {}, { DatabaseSync: Replaced })).toMatchObject({
      kind: "held",
      reason: "store_unavailable",
    });
    expect(closed).toBe(true);
    expect(existsSync(f.queue + ".old")).toBe(true);
  });

  it("uses a new read-only connection and erases its key on both returns and errors", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const opens: boolean[] = [];
    let closed = 0;
    let fault = false;
    class Observed extends sqlite.DatabaseSync {
      constructor(path: string, options?: { timeout?: number; readOnly?: boolean }) {
        super(path, options);
        opens.push(options?.readOnly === true);
      }
      override prepare(sql: string) {
        if (fault && sql.includes("FROM main.control_nonces")) throw new Error(f.path(keyId));
        return super.prepare(sql);
      }
      override close() {
        super.close();
        closed++;
      }
    }
    const module = { DatabaseSync: Observed };
    const spy = vi.spyOn(keyFile, "readControlKey");
    t.onTestFinished(() => spy.mockRestore());
    expect((await f.read(sign(), {}, module)).kind).toBe("claim_candidate");
    fault = true;
    expect(await f.read(sign(), {}, module)).toEqual({
      kind: "held",
      reason: "store_unavailable",
      keyId,
      requestId: "ctl_One",
    });
    expect(opens).toEqual([true, true]);
    expect(closed).toBe(2);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(
      spy.mock.calls.every(([, , data]) => data.length === 32 && data.every((byte) => byte === 0)),
    ).toBe(true);
  });

  it("drops a candidate on close failure without disclosing the error", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.onTestFinished(() => warn.mockRestore());
    class CloseFailed extends sqlite.DatabaseSync {
      override close() {
        super.close();
        throw new Error(f.path(keyId));
      }
    }
    expect(await f.read(sign(), {}, { DatabaseSync: CloseFailed })).toEqual({
      kind: "held",
      reason: "store_unavailable",
      keyId,
      requestId: "ctl_One",
    });
    expect(warn.mock.calls).toEqual([["workflow_initialization_sqlite_close_failed"]]);
  });

  it("checks the nonce in the same snapshot and reopens on the next preflight", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    let changed = false;
    class DuringRead extends sqlite.DatabaseSync {
      override prepare(sql: string) {
        if (!changed && sql.includes("FROM main.control_nonces")) {
          changed = true;
          f.db((db) =>
            db
              .prepare(
                "INSERT INTO control_nonces(key_id,nonce,request_id,consumed_at) VALUES(?,?,?,?)",
              )
              .run(keyId, nonce, "ctl_First", now),
          );
        }
        return super.prepare(sql);
      }
    }
    const held = { mode: "held" as const };
    const request = sign(enable);
    expect((await f.read(request, held, { DatabaseSync: DuringRead })).kind).toBe(
      "resume_candidate",
    );
    expect(changed).toBe(true);
    expect(await f.read(request, held)).toMatchObject({ kind: "held", reason: "nonce_reused" });
  });

  it("does not let a temporary table shadow a persistent nonce", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.db((db) =>
      db.prepare("INSERT INTO control_nonces VALUES(?,?,?,?)").run(keyId, nonce, "ctl_First", now),
    );
    class Shadow extends sqlite.DatabaseSync {
      constructor(path: string, options?: { timeout?: number; readOnly?: boolean }) {
        super(path, options);
        this.exec("CREATE TEMP TABLE control_nonces(key_id TEXT,nonce TEXT)");
      }
    }
    expect(await f.read(sign(), {}, { DatabaseSync: Shadow })).toMatchObject({
      kind: "refused",
      reason: "nonce_reused",
    });
  });

  it("refuses the same key and nonce twice in SQLite while retaining independent keys", (t) => {
    const f = fixture(t);
    f.add(keyId);
    f.add("Other");
    f.db((db) => {
      const stmt = db.prepare("INSERT INTO control_nonces VALUES(?,?,?,?)");
      stmt.run(keyId, nonce, "ctl_One", now);
      expect(() => stmt.run(keyId, nonce, "ctl_Two", now)).toThrow(/UNIQUE/);
      expect(stmt.run("Other", nonce, "ctl_Two", now).changes).toBe(1);
      expect(() =>
        db
          .prepare("UPDATE control_keys SET key_id=? WHERE key_id='Other'")
          .run(keyId.toLowerCase()),
      ).toThrow(/UNIQUE/);
    });
  });
});

describe.skipIf(process.platform !== "darwin")("reviewed recovery evidence", () => {
  it.for(["ordinary", "held"] as const)(
    "preserves invalid context before decoding in %s mode",
    (mode) => {
      const restore = {
        projectId: mustOk(parseProjectId("prj_Else")),
        detectedAt: now,
        freshKeyId: keyId,
        phase: "completed" as const,
      };
      const reader = { capability: vi.fn(), nonceUsed: vi.fn(), earlierKeysRevoked: vi.fn() };
      const request = signed(keyId, randomBytes(32));
      expect(verifyControlRequest(request, { projectId, now, mode, restore }, reader)).toEqual({
        kind: mode === "held" ? "held" : "refused",
        reason: "invalid_context",
      });
      expect(reader.capability).not.toHaveBeenCalled();
    },
  );

  it("cannot silently rewind a restore reference to another key with an identical timestamp", async (t) => {
    const f = fixture(t);
    const old = f.restore("before");
    f.restore("after");
    f.execute("UPDATE queue_meta SET latest_restore_key_id='before'");
    expect(await f.read(old())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
    expect(await f.read(old({ op: "key.revoke", target: "after" }))).toMatchObject({
      kind: "held",
    });
  });

  it("will not resume while an active key falsely claims the latest generation", async (t) => {
    const f = fixture(t);
    const fresh = f.restore("fresh");
    f.add(keyId, "fresh", past);
    expect(await f.read(fresh(enable))).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
    expect(await f.read(fresh(enable), { mode: "held" })).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  it("checks the canonical issuance time on every active key at resume", async (t) => {
    const f = fixture(t);
    const fresh = f.restore("fresh");
    f.add(keyId, "fresh");
    f.execute("UPDATE control_keys SET issued_at='9999-99-99T00:00:00.000Z' WHERE key_id='Key_a'");
    expect(await f.read(fresh(enable))).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  it("binds the verified restore evidence to the project, set, phase and time", async (t) => {
    const f = fixture(t);
    const fresh = f.restore("fresh");
    const expected = {
      projectId,
      storeSetId,
      detectedAt: now,
      freshKeyId: "fresh",
      phase: "recovering" as const,
    };
    for (const expectedRestore of [
      null,
      { ...expected, storeSetId: "elsewhere" },
      { ...expected, projectId: mustOk(parseProjectId("prj_Else")) },
      { ...expected, detectedAt: past },
      { ...expected, phase: "completed" as const },
    ]) {
      expect(await f.read(fresh(), { expectedRestore })).toMatchObject({
        kind: "held",
        reason: "store_set_diverged",
      });
    }
  });

  it("rejects missing proof that no restore has occurred", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    const settings = { ...f.scope };
    Reflect.deleteProperty(settings, "expectedRestore");
    expect(await verifyStoredControlRequest(sqlite, sign(), settings)).toMatchObject({
      kind: "held",
      reason: "store_set_diverged",
    });
  });

  function record(f: ReturnType<typeof fixture>, role: "queue" | "projection", from: number) {
    f.db((db) =>
      db
        .prepare(
          `INSERT INTO schema_migrations
      (role,from_version,to_version,project_id,store_set_id,backup_name,backup_sha256,migrated_at,status)
      VALUES(?,?,?,?,?,?,?,?,'applied')`,
        )
        .run(
          role,
          from,
          from + 1,
          projectId,
          storeSetId,
          "migration-" + role + "-" + randomUUID(),
          "a".repeat(64),
          now,
        ),
    );
  }

  it("preserves both original migrations and a new queue entry", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    record(f, "queue", 1);
    record(f, "projection", 1);
    record(f, "queue", 2);
    expect((await f.read(sign())).kind).toBe("claim_candidate");
  });
  it.for([
    "UPDATE schema_migrations SET backup_sha256='broken'",
    "UPDATE schema_migrations SET store_set_id=NULL",
    "UPDATE schema_migrations SET backup_name='wrong'",
    "UPDATE schema_migrations SET migrated_at='not a date'",
    "PRAGMA ignore_check_constraints=ON; UPDATE schema_migrations SET from_version=0",
    "PRAGMA ignore_check_constraints=ON; UPDATE schema_migrations SET to_version=5",
    "PRAGMA ignore_check_constraints=ON; UPDATE schema_migrations SET role='projection'",
  ])("checks an applied migration again: %s", async (sql, t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    record(f, "queue", 2);
    f.execute(sql);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });

  it("requires the initial queue proof if an initial projection proof survives", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    record(f, "projection", 1);
    record(f, "queue", 2);
    expect(await f.read(sign())).toMatchObject({ kind: "held", reason: "store_set_diverged" });
  });
});

describe("retained projection migrations", () => {
  it.for(["UTF-8", "UTF-16le", "UTF-16be"])("keeps a version 2 ledger in %s", (encoding) => {
    dbAt(":memory:", (db) => {
      db.exec(`PRAGMA encoding = '${encoding}'`);
      createSchema(db, "projection");
      expect(schemaVersion(db, "projection")).toBe(2);
      expect(db.prepare("PRAGMA encoding").get()?.["encoding"]).toBe(encoding);
      const name = "migration-projection-" + randomUUID();
      const sha256 = "f".repeat(64);
      db.prepare("INSERT INTO schema_migrations VALUES('projection',1,2,?,?,?,?,?,'applied')").run(
        projectId,
        storeSetId,
        name,
        sha256,
        now,
      );
      const read = () =>
        readMigrations(db, "projection", { projectId, maxSegmentBytes: 4096 }).projection;
      expect(read()).toEqual({
        role: "projection",
        projectId,
        storeSetId,
        backup: { name, sha256 },
        migratedAt: now,
        status: "applied",
      });
      db.prepare("UPDATE schema_migrations SET migrated_at=?").run(now + "\0extra");
      expect(read).toThrow("migration_failed");
    });
  });
});

describe.skipIf(process.platform !== "darwin")(
  "control queue evidence at first observation",
  () => {
    it.for(["-wal", "-shm"])(
      "checks the first %s identity before opening the queue",
      async (suffix, t) => {
        const f = fixture(t);
        const sign = f.add(keyId);
        expect((await f.read(sign())).kind).toBe("claim_candidate");
        const inspect = files.observeDatabase;
        const spy = vi
          .spyOn(files, "observeDatabase")
          .mockImplementationOnce(async (paths, path) => {
            const result = await inspect(paths, path);
            const name = path + suffix;
            renameSync(name, name + ".before");
            writeFileSync(name, readFileSync(name + ".before"), { flag: "wx", mode: 0o600 });
            return result;
          });
        t.onTestFinished(() => spy.mockRestore());
        const result = await f.read(sign());
        expect(existsSync(f.queue + suffix + ".before")).toBe(true);
        expect(result).toMatchObject({ kind: "held", reason: "store_set_diverged" });
      },
    );

    it("keeps a ledger read error distinct from a conflicting migration", async (t) => {
      const f = fixture(t);
      const sign = f.add(keyId);
      class Unreadable extends sqlite.DatabaseSync {
        override prepare(sql: string) {
          if (sql.includes("FROM main.schema_migrations")) throw new Error(f.queue);
          return super.prepare(sql);
        }
      }
      expect(await f.read(sign(), {}, { DatabaseSync: Unreadable })).toEqual({
        kind: "held",
        reason: "store_unavailable",
        keyId,
        requestId: "ctl_One",
      });
    });

    it.for(["lost", "not a key", "nonroot"])(
      "holds a revoked key with a broken restore link: %s",
      async (id, t) => {
        const f = fixture(t);
        f.add(keyId);
        f.add("nonroot");
        f.revoke(keyId);
        f.revoke("nonroot");
        const fresh = f.restore("restored");
        f.db((db) => {
          db.exec("PRAGMA foreign_keys=OFF");
          db.prepare("UPDATE control_keys SET restore_key_id=? WHERE key_id=?").run(id, keyId);
        });
        const hold = { kind: "held", reason: "store_set_diverged" };
        expect(await f.read(fresh(enable))).toMatchObject(hold);
        f.complete();
        expect(await f.read(fresh())).toMatchObject(hold);
      },
    );

    it("bounds the stored reason in bytes before inspecting its contents", async (t) => {
      const f = fixture(t);
      const prior = f.add(keyId);
      f.revoke(keyId);
      const reason = "한".repeat(21845) + "x";
      expect(Buffer.byteLength(reason)).toBe(65536);
      const update = (value: string) =>
        f.db((db) =>
          db
            .prepare("UPDATE control_keys SET revocation_reason=? WHERE key_id=?")
            .run(value, keyId),
        );
      update(reason);
      expect(await f.read(prior())).toMatchObject({ kind: "refused", reason: "revoked_key" });
      update(reason + "x");
      const hold = { kind: "held", reason: "store_set_diverged" };
      expect(await f.read(prior())).toMatchObject(hold);
      const fresh = f.restore("restored");
      expect(await f.read(fresh(enable))).toMatchObject(hold);
      f.complete();
      expect(await f.read(fresh())).toMatchObject(hold);
    });
  },
);

describe.skipIf(process.platform !== "darwin")("consistent revocation evidence", () => {
  it.for(["", "  ", "\t", "\r\n", "\u00a0\u2003\u3000\ufeff", "\x00", "\u0001", "before"])(
    "checks the same revoked record on direct lookup and both sides of recovery: %#",
    async (example, t) => {
      const f = fixture(t);
      const sign = f.add(keyId);
      f.revoke(keyId);
      f.db((db) =>
        db
          .prepare("UPDATE control_keys SET revoked_at=?, revocation_reason=? WHERE key_id=?")
          .run(example === "before" ? past : now, example === "before" ? "lost" : example, keyId),
      );
      const hold = { kind: "held", reason: "store_set_diverged" };
      expect(await f.read(sign())).toMatchObject(hold);
      const fresh = f.restore("restored");
      expect(await f.read(fresh(enable))).toMatchObject(hold);
      f.complete();
      expect(await f.read(fresh())).toMatchObject(hold);
    },
  );
  it("accepts non-ASCII reasons at the same recorded instant", async (t) => {
    const f = fixture(t);
    const sign = f.add(keyId);
    f.revoke(keyId);
    f.execute("UPDATE control_keys SET revocation_reason='교체'");
    expect(await f.read(sign())).toMatchObject({ kind: "refused", reason: "revoked_key" });
    const fresh = f.restore("restored");
    expect((await f.read(fresh(enable))).kind).toBe("claim_candidate");
    f.complete();
    expect((await f.read(fresh())).kind).toBe("claim_candidate");
  });
});
