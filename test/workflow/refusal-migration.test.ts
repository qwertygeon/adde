import { appendFile, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  upgradeControlQueue,
  upgradeRefusalQueue,
} from "../../src/workflow/storage/work-store-session.js";
import {
  commitWork,
  findWorkSubmission,
  linkWorkSubmission,
  readWorkStore,
  recoverWorkStore,
} from "../../src/workflow/storage/work-store.js";
import { mustOk } from "./domain/helpers/fixtures.js";
import { claimFixture, rows } from "./helpers/control-claim.js";
import { deliveryFixture } from "./helpers/control-delivery.js";
import { database, newWork, original, sqlite, workStore } from "./helpers/control-store.js";
import {
  amend,
  backup,
  backups,
  change,
  cuts,
  deliveries,
  interrupt,
  ledger,
  migrate,
  preflight,
  version,
} from "./helpers/refusal-migration.js";

const upgraded = { ok: true, value: { kind: "upgraded", version: 4 } };
const current = { ok: true, value: { kind: "current", version: 4 } };
const failed = { ok: false };
const applied = { from_version: 3, to_version: 4, status: "applied" };

describe("explicit upgrade to a queue with pre-execution refusals", () => {
  it("requires the prior upgrade and never skips, reverses or repeats it", async (t) => {
    const s = await workStore(t);
    expect(await migrate(s)).toMatchObject(failed);
    expect(version(s)).toBe(2);
    expect(await backups(s)).toEqual([]);
    mustOk(await upgradeControlQueue(sqlite, s.options));
    const w = await s.create();
    const prior = ledger(s);
    const alias = { ...original, submissionId: "also" };
    const other = { ...alias, submitterId: "other" };
    expect(mustOk(await linkWorkSubmission(sqlite, s.options, alias))?.kind).toBe("linked");
    expect(mustOk(await linkWorkSubmission(sqlite, s.options, other))?.kind).toBe("conflict");
    const read = await s.read();
    const copy = await readFile(s.log);
    expect(await migrate(s)).toEqual(upgraded);
    expect(ledger(s)).toMatchObject([...prior, applied]);
    const saved = ledger(s);
    const files = await backups(s);
    expect(files).toHaveLength(2);
    expect((await stat(backup(s))).mode & 0o777).toBe(0o600);
    expect(database(backup(s), (db) => db.prepare("PRAGMA user_version").get())).toMatchObject({
      user_version: 3,
    });
    expect(await s.read()).toEqual(read);
    expect(await readFile(s.log)).toEqual(copy);
    expect(await upgradeControlQueue(sqlite, s.options)).toMatchObject(failed);
    expect(await commitWork(sqlite, s.options, w.plan(read))).toMatchObject({
      ok: false,
      error: "stale_work_base",
    });
    expect(mustOk(await findWorkSubmission(sqlite, s.options, alias)).kind).toBe("exact");
    expect(mustOk(await findWorkSubmission(sqlite, s.options, other)).kind).toBe("conflict");
    mustOk(await commitWork(sqlite, s.options, w.plan(await s.read())));
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).works).toEqual([w.planned]);
    expect(await migrate(s)).toEqual(current);
    expect(ledger(s)).toEqual(saved);
    expect(await backups(s)).toEqual(files);
  });

  it("retains the original outcome, refusal aliases, delivery progress and nonce through restart", async (t) => {
    const s = await deliveries(t);
    const before = await s.freeze();
    expect(before.receipts).toEqual([s.first, s.second.receipt, s.third.receipt]);
    expect(before.deliveries).toEqual(["collected", "published", "waiting"]);
    const key = await stat(s.path, { bigint: true });
    const response = await stat(s.names("second").final, { bigint: true });
    expect(await migrate(s)).toEqual(upgraded);
    expect(await s.freeze()).toEqual(before);
    expect(mustOk(await s.restart()).kind).toBe("ready");
    expect((await stat(s.path, { bigint: true })).ctimeNs).toBe(key.ctimeNs);
    expect((await stat(s.names("second").final, { bigint: true })).ctimeNs).toBe(response.ctimeNs);
    expect(await s.lookup(false)).toEqual({ kind: "denied" });
    expect(await s.lookup()).toEqual({ kind: "found", response: s.completed });
    expect(mustOk(await s.publish())).toBe("collected");
    expect(mustOk(await s.receive("second"))).toEqual(s.second.answer);
    expect(mustOk(await s.ack(s.second.answer.eventId, "second"))).toBe("collected");
    expect(mustOk(await s.publish("third"))).toBe("published");
    expect(mustOk(await s.receive("third"))).toEqual(s.third.answer);
    expect(await preflight(s)).toMatchObject({ kind: "refused", reason: "nonce_reused" });
    await s.replay("fourth");
    expect(s.counts()).toEqual(rows(1, 3));
    expect(await migrate(s)).toEqual(current);
    expect(s.ledger()).toEqual(before.nonce);
    expect(await s.files()).toHaveLength(1);
  });

  it("can finish a pending request after migration and add new work and verified keys", async (t) => {
    const s = await deliveryFixture(t, "accepted");
    const before = await s.find();
    expect(await migrate(s)).toEqual(upgraded);
    expect(await s.find()).toEqual(before);
    const response = await s.result();
    expect(mustOk(await s.publish())).toBe("published");
    expect(mustOk(await s.receive())).toEqual(response);
    s.revoke();
    expect(await preflight(s)).toMatchObject({ kind: "refused", reason: "revoked_key" });
    const key = await s.addKey("Another");
    const later = newWork(await s.read(), "Another", {
      ...original,
      pageId: "other",
      submissionId: "new",
    });
    mustOk(await commitWork(sqlite, s.options, later.creation));
    expect(
      mustOk(await s.claim("newer", key.sign({ id: "ctl_Second", target: later.created.work.id })))
        .kind,
    ).toBe("accepted");
    await s.result("newer");
    expect(s.counts()).toEqual(rows(2));
    expect(await migrate(s)).toEqual(current);
    expect((await s.read()).works).toHaveLength(2);
  });

  it("does not touch unavailable key or response files during a schema-only change", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    await rename(s.path, s.path + ".unavailable");
    const file = s.names().final;
    await rename(file, file + ".unavailable");
    expect(await migrate(s)).toEqual(upgraded);
    expect(await migrate(s)).toEqual(current);
    expect(mustOk(await s.find())).toEqual(s.first);
    expect(s.state()).toBe("published");
    expect(await s.files()).toHaveLength(1);
    expect(await readFile(file + ".unavailable")).toEqual(Buffer.from(JSON.stringify(s.completed)));
  });

  it.for(cuts)("is atomic and resumes after %s", async (point, t) => {
    const s = await deliveryFixture(t);
    await s.replay();
    const log = await s.logBytes(),
      nonce = s.ledger(),
      digest = s.digest();
    const engine = interrupt(point);
    expect(await migrate(s, engine)).toMatchObject(failed);
    expect(engine.interrupted()).toBe(true);
    const durable = point !== "moving" && point !== "plannedBefore";
    expect(version(s)).toBe(durable ? 4 : 3);
    if (durable && point !== "appliedAfter") {
      expect(ledger(s).at(-1)).toMatchObject({ ...applied, status: "planned" });
      expect(await s.restart()).toMatchObject(failed);
      expect(await s.find()).toMatchObject(failed);
      expect(await preflight(s)).toMatchObject({ kind: "held" });
      expect(await s.publish()).toMatchObject(failed);
      expect(await s.claim("notyet")).toMatchObject(failed);
      expect(await upgradeControlQueue(sqlite, s.options)).toMatchObject(failed);
    } else {
      expect(mustOk(await s.find())).toEqual(s.first);
    }
    const snapshots = await backups(s);
    expect(await migrate(s)).toEqual(durable ? current : upgraded);
    expect(await backups(s)).toHaveLength(snapshots.length + (durable ? 0 : 1));
    expect(ledger(s).at(-1)).toMatchObject(applied);
    expect(await migrate(s)).toEqual(current);
    expect(await s.logBytes()).toEqual(log);
    expect(s.ledger()).toEqual(nonce);
    expect(s.digest()).toEqual(digest);
    expect(s.counts()).toEqual(rows(1, 1));
  });
});

describe("supported rows and retained use", () => {
  it.for([3, 4])(
    "stops every reader on an unrecognized stored kind in format %s",
    async (format, t) => {
      const s = await deliveryFixture(t);
      if (format === 4) expect(await migrate(s)).toEqual(upgraded);
      // Model a damaged row in this isolated fixture. All readers use fresh connections.
      s.change(
        "PRAGMA ignore_check_constraints=ON; INSERT INTO control_submissions VALUES('other','evt_Other','unknown','waiting'); PRAGMA ignore_check_constraints=OFF",
      );
      expect(await preflight(s)).toMatchObject({ kind: "held" });
      expect(await s.lookup()).toMatchObject({ kind: "unavailable" });
      expect(await s.restart()).toMatchObject(failed);
      expect(await migrate(s)).toMatchObject(failed);
    },
  );

  it("allows later verification without losing the last use known to the snapshot", async (t) => {
    const s = await claimFixture(t);
    s.change("UPDATE control_keys SET last_verified_at='2026-12-12T00:02:00.000Z'");
    expect(await migrate(s)).toEqual(upgraded);
    expect(await migrate(s)).toEqual(current);
    for (const value of [
      "NULL",
      "''",
      "'2026-12-12T00:01:00.000Z'",
      "'2026-02-30T01:00:00.000Z'",
    ]) {
      s.change("UPDATE control_keys SET last_verified_at=" + value);
      expect(await migrate(s)).toMatchObject(failed);
    }
    s.change("UPDATE control_keys SET last_verified_at='2026-12-12T00:03:00.000Z'");
    expect(await migrate(s)).toEqual(current);
    s.change(
      "UPDATE control_keys SET revoked_at='2026-12-12T00:01:00.000Z',revocation_reason='example'",
    );
    expect(await migrate(s)).toMatchObject(failed);
    s.change("UPDATE control_keys SET revoked_at=last_verified_at");
    expect(await migrate(s)).toEqual(current);
  });

  it("pins the prior ledger without needing a chain of older snapshot files", async (t) => {
    const s = await claimFixture(t);
    const [prior] = ledger(s);
    const name = prior?.["backup_name"];
    if (typeof name !== "string") throw Error("missing prior step");
    await rename(join(s.runtime, name), join(s.runtime, name + ".archived"));
    expect(await migrate(s)).toEqual(upgraded);
    expect(ledger(s)[0]).toEqual(prior);
    expect(await migrate(s)).toEqual(current);
    s.change("UPDATE schema_migrations SET backup_sha256=printf('%064d',0) WHERE from_version=2");
    expect(await migrate(s)).toMatchObject(failed);
  });
});

describe("key lifetime evidence", () => {
  it.for([
    "revoked_at='bad', revocation_reason='example'",
    "revoked_at='2001-01-01T00:00:00.000Z', revocation_reason='example'",
    "revoked_at=issued_at, revocation_reason='  '",
    "revoked_at=issued_at, revocation_reason=printf('%065537d',0)",
  ])("rejects invalid revocation of a previously active key: %s", async (change, t) => {
    const s = await claimFixture(t);
    expect(await migrate(s)).toEqual(upgraded);
    s.change("UPDATE control_keys SET " + change);
    expect(await preflight(s)).toMatchObject({ kind: "held" });
    expect(await migrate(s)).toMatchObject(failed);
    expect(version(s)).toBe(4);
    expect(ledger(s).at(-1)).toMatchObject(applied);
    s.revoke();
    expect(await migrate(s)).toEqual(current);
  });
  it("validates issue and revocation times before taking the format 3 snapshot", async (t) => {
    const s = await claimFixture(t);
    const files = await backups(s);
    s.change("UPDATE control_keys SET issued_at='bad'");
    expect(await migrate(s)).toMatchObject(failed);
    expect(version(s)).toBe(3);
    expect(await backups(s)).toEqual(files);
  });
});

describe("writer coordination", () => {
  it.for(["before", "after"])("keeps an interrupted log hold %s the upgrade", async (stage, t) => {
    const s = await deliveryFixture(t, "accepted");
    if (stage === "after") expect(await migrate(s)).toEqual(upgraded);
    const files = await backups(s);
    let concurrent;
    const result = await s.settle("first", {}, sqlite, {
      async write(file, bytes, offset) {
        concurrent = await migrate(s);
        return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
      },
      async sync() {
        throw Error("example log not flushed");
      },
    });
    expect(concurrent).toMatchObject({ error: "writer_busy" });
    expect(result).toMatchObject({ error: "log_unflushable" });
    const bytes = await s.logBytes(),
      pending = s.pending();
    expect(pending?.["log_failure"]).toBe("log_unflushable");
    expect(await migrate(s)).toMatchObject({ error: "log_unflushable" });
    expect(await backups(s)).toEqual(files);
    expect(await s.logBytes()).toEqual(bytes);
    expect(s.pending()).toEqual(pending);
    expect(version(s)).toBe(stage === "after" ? 4 : 3);
  });

  it("rejects a valid but changed queue when activating on a fresh connection", async (t) => {
    const s = await claimFixture(t);
    let changed = false;
    class Modified extends sqlite.DatabaseSync {
      private staged = false;
      override exec(sql: string) {
        if (sql.startsWith("ALTER TABLE control_nonce_windows")) this.staged = true;
        super.exec(sql);
        if (this.staged && sql === "COMMIT") {
          this.staged = false;
          super.exec("UPDATE control_keys SET holder_label='different'");
          changed = true;
        }
      }
    }
    expect(await migrate(s, { DatabaseSync: Modified })).toMatchObject(failed);
    expect(changed).toBe(true);
    expect(ledger(s).at(-1)?.["status"]).toBe("planned");
    expect(await migrate(s)).toMatchObject(failed);
    expect(await s.restart()).toMatchObject(failed);
    s.change("UPDATE control_keys SET holder_label='test'");
    expect(await migrate(s)).toEqual(current);
  });
});

describe("migration evidence", () => {
  it("rejects a partially upgraded starting queue and an active restore", async (t) => {
    const s = await claimFixture(t);
    const names = await backups(s);
    for (const sql of [
      "UPDATE schema_migrations SET status='planned' WHERE from_version=2",
      "UPDATE schema_migrations SET status='applied'; UPDATE control_keys SET restore_key_id=key_id",
      "UPDATE control_keys SET restore_key_id=NULL; UPDATE queue_meta SET disabled_at='2026-12-12T00:00:00.000Z',disabled_reason='requested'",
    ]) {
      s.change(sql);
      expect(await migrate(s)).toMatchObject(failed);
      expect(version(s)).toBe(3);
      expect(await backups(s)).toEqual(names);
    }
    expect(
      await upgradeRefusalQueue(sqlite, { ...s.options, setOperation: "incomplete" }),
    ).toMatchObject({ ok: false, error: "set_operation_pending" });
  });

  it.for([
    "DELETE FROM schema_migrations WHERE from_version=2",
    "DELETE FROM schema_migrations WHERE from_version=3",
    "UPDATE schema_migrations SET store_set_id=NULL WHERE from_version=3",
    "UPDATE schema_migrations SET status='planned' WHERE from_version=2",
    "UPDATE schema_migrations SET project_id='prj_Elsewhere' WHERE from_version=2",
    "UPDATE schema_migrations SET store_set_id='other' WHERE from_version=3",
    "UPDATE schema_migrations SET backup_name='none' WHERE from_version=3",
    "UPDATE schema_migrations SET backup_sha256=upper(backup_sha256) WHERE from_version=2",
    "PRAGMA user_version=3",
    "CREATE INDEX unrecognized ON control_submissions(kind)",
    "PRAGMA journal_mode=DELETE",
  ])("requires both verified upgrades and the exact live schema for %s", async (sql, t) => {
    const s = await claimFixture(t);
    expect(await migrate(s)).toEqual(upgraded);
    expect((await preflight(s)).kind).toBe("claim_candidate");
    const names = await backups(s);
    s.change(sql);
    expect(await preflight(s)).toMatchObject({ kind: "held" });
    expect(await s.claim()).toMatchObject(failed);
    expect(await s.restart()).toMatchObject(failed);
    expect(await migrate(s)).toMatchObject(failed);
    expect(await backups(s)).toEqual(names);
  });

  it.for(["planned", "applied"])("rejects a damaged snapshot when %s", async (status, t) => {
    const s = await deliveryFixture(t);
    if (status === "planned")
      expect(await migrate(s, interrupt("plannedAfter"))).toMatchObject(failed);
    else expect(await migrate(s)).toEqual(upgraded);
    const names = await backups(s),
      before = ledger(s);
    expect(before.at(-1)?.["status"]).toBe(status);
    await appendFile(backup(s), "changed");
    expect(await migrate(s)).toMatchObject(failed);
    expect(await backups(s)).toEqual(names);
    expect(ledger(s)).toEqual(before);
    expect(s.counts()).toEqual(rows(1));
  });

  it.for([
    "UPDATE control_submissions SET delivery='waiting' WHERE submission_id='second'",
    "UPDATE control_submissions SET delivery='published' WHERE submission_id='first'",
    "UPDATE control_submissions SET submission_id='substitute' WHERE submission_id='first'",
    "UPDATE control_nonce_windows SET retain_through_ms=retain_through_ms-1",
    "UPDATE schema_migrations SET migrated_at='2026-12-01T03:00:00.000Z' WHERE from_version=2",
    "UPDATE control_keys SET secret_ref='another-file'",
  ])("compares old evidence even with a consistent current cursor for %s", async (sql, t) => {
    const s = await deliveries(t);
    expect(await migrate(s)).toEqual(upgraded);
    amend(s, sql);
    expect((await readWorkStore(sqlite, s.options)).ok).toBe(true);
    expect(await migrate(s)).toMatchObject(failed);
  });

  it("enforces the frozen snapshot until activation even for legitimate later progress", async (t) => {
    const s = await deliveryFixture(t);
    expect(await migrate(s, interrupt("plannedAfter"))).toMatchObject(failed);
    amend(s, "UPDATE control_submissions SET delivery='published'");
    expect(await migrate(s)).toMatchObject(failed);
    amend(s, "UPDATE control_submissions SET delivery='waiting'");
    s.change("UPDATE control_keys SET last_verified_at=''");
    expect(await migrate(s)).toMatchObject(failed);
    expect(ledger(s).at(-1)?.["status"]).toBe("planned");
    s.change("UPDATE control_keys SET last_verified_at=NULL");
    expect(await migrate(s)).toEqual(current);
    s.change("UPDATE control_keys SET last_verified_at='2026-12-12T01:00:00.000Z'");
    mustOk(await s.publish());
    expect(await migrate(s)).toEqual(current);
  });

  it("preserves long, byte-distinct metadata and revocations even for unused keys", async (t) => {
    const s = await claimFixture(t);
    s.revoke();
    s.change("UPDATE control_keys SET holder_label=printf('%032768d',0) || '가'");
    expect(await migrate(s)).toEqual(upgraded);
    s.change("UPDATE control_keys SET holder_label=printf('%032768d',0) || '나'");
    expect(await migrate(s)).toMatchObject(failed);
    s.change("UPDATE control_keys SET holder_label=printf('%032768d',0) || '가'");
    expect(await migrate(s)).toEqual(current);
    s.change("UPDATE control_keys SET revoked_at=NULL, revocation_reason=NULL");
    expect(await migrate(s)).toMatchObject(failed);
    s.change("DELETE FROM control_keys");
    expect(await migrate(s)).toMatchObject(failed);
  });

  it("preserves nonce ownership and rejects an orphan refusal or unsupported kind", async (t) => {
    const s = await deliveryFixture(t);
    const sql =
      "INSERT INTO control_submissions VALUES('declined','evt_Decline','refused','waiting')";
    expect(() => change(s, sql)).toThrow();
    expect(await migrate(s)).toEqual(upgraded);
    // Format 4 now recognizes 'refused'. Preserve the independent reader checks for an unknown kind.
    change(s, "PRAGMA ignore_check_constraints=ON;" + sql.replace("'refused'", "'future'"));
    expect(await preflight(s)).toMatchObject({ kind: "held", reason: "store_unavailable" });
    expect(await s.lookup()).toEqual({ kind: "unavailable" });
    change(s, "UPDATE control_submissions SET kind='refused' WHERE submission_id='declined'");
    // Even a supported kind cannot be used to write or publish without its confirmed event.
    expect(() => change(s, "UPDATE control_nonce_windows SET acceptance_id='evt_Decline'")).toThrow(
      /FOREIGN KEY/,
    );
    expect(() =>
      change(
        s,
        "INSERT INTO control_submissions VALUES('another','evt_Decline','refused','waiting')",
      ),
    ).toThrow();
    expect(() =>
      change(
        s,
        "INSERT INTO control_submissions VALUES('declined','evt_Other','refused','waiting')",
      ),
    ).toThrow();
    expect(await s.restart()).toMatchObject(failed);
    expect(await s.publish("declined")).toMatchObject(failed);
    expect(await migrate(s)).toMatchObject(failed);
    expect(await s.files()).toEqual([]);
  });
});
