import { createHash } from "node:crypto";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { withEventLogWriter } from "../../src/workflow/storage/event-log-file.js";
import {
  inspectDatabase,
  observePaths,
  withDatabase,
} from "../../src/workflow/storage/store-files.js";
import { appendFile, copyFile, readFile, rename, unlink } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { claimCancellation } from "../../src/workflow/storage/control-claim.js";
import { readHistory } from "../../src/workflow/storage/work-history.js";
import { controlDigest } from "../../src/workflow/storage/control-receipts.js";
import {
  readWorkStore,
  recoverWorkStore,
  commitWork,
} from "../../src/workflow/storage/work-store.js";
import { upgradeControlQueue } from "../../src/workflow/storage/work-store-session.js";
import { at, makeSeqIds, mustOk } from "./domain/helpers/fixtures.js";
import { claimFixture, rows, type ClaimFixture } from "./helpers/control-claim.js";
import { database, newWork, now, sqlite, workStore } from "./helpers/control-store.js";

const failed = { ok: false };
const stages = [
  "before intent",
  "after intent",
  "during projection",
  "after projection",
  "before submission",
  "before final commit",
  "after final commit",
] as const;
type Stage = (typeof stages)[number] | "before nonce" | "before window";
function interrupted(at: Stage) {
  let hit = false;
  function stop() {
    hit = true;
    throw new Error("fixture interruption");
  }
  class Interrupted extends sqlite.DatabaseSync {
    private stage: "intent" | "projection" | "final" | null = null;
    override prepare(sql: string) {
      if (sql.includes("INSERT INTO main.commit_intents")) this.stage = "intent";
      if (sql.includes("INSERT INTO event_observations")) {
        this.stage = "projection";
        if (at === "during projection") stop();
      }
      if (sql.includes("INSERT INTO main.control_submissions")) {
        this.stage = "final";
        if (at === "before submission") stop();
      }
      if (at === "before nonce" && sql.includes("INSERT INTO main.control_nonces")) stop();
      if (at === "before window" && sql.includes("INSERT INTO main.control_nonce_windows")) stop();
      return super.prepare(sql);
    }
    override exec(sql: string) {
      if (
        sql === "COMMIT" &&
        ((this.stage === "intent" && at === "before intent") ||
          (this.stage === "final" && at === "before final commit"))
      )
        stop();
      super.exec(sql);
      if (
        sql === "COMMIT" &&
        ((this.stage === "intent" && at === "after intent") ||
          (this.stage === "projection" && at === "after projection") ||
          (this.stage === "final" && at === "after final commit"))
      )
        stop();
    }
  }
  return { engine: { DatabaseSync: Interrupted }, hit: () => hit };
}

async function interrupt(s: ClaimFixture, stage: Stage, id = "first") {
  const point = interrupted(stage);
  const result = await claimCancellation(point.engine, s.options, s.settings, id, s.body);
  expect(point.hit()).toBe(true);
  expect(result).toMatchObject(failed);
}
function pending(s: ClaimFixture) {
  const row = database(s.queue, (db) =>
    db.prepare("SELECT prepared_log,event_id,mutations_json FROM commit_intents").get(),
  );
  const raw = row?.["prepared_log"];
  if (!(raw instanceof Uint8Array)) throw new Error("missing durable intent");
  return { id: row?.["event_id"], bytes: Buffer.from(raw), mutation: row?.["mutations_json"] };
}

describe("recovering an authenticated submission", () => {
  for (const replay of [false, true]) {
    const kind = replay ? "refused" : "accepted";
    it.for(replay ? stages : ([...stages, "before nonce", "before window"] as const))(
      kind + " across %s",
      async (stage, context) => {
        const s = await claimFixture(context);
        const first = replay ? mustOk(await s.claim("original")) : null;
        const before = await readFile(s.log);
        const prior = await s.read();
        await interrupt(s, stage);
        const writing = stage !== "before intent" && stage !== "after final commit";
        const logComplete = stage !== "before intent" && stage !== "after intent";
        const after = await readFile(s.log);
        const finished = rows(1, replay ? 1 : 0);
        expect(s.counts()).toEqual(
          stage === "after final commit" ? finished : rows(replay ? 1 : 0, 0, writing ? 1 : 0),
        );
        const intent = writing ? pending(s) : null;
        if (intent) {
          expect(after).toEqual(logComplete ? Buffer.concat([before, intent.bytes]) : before);
          expect(await s.find()).toMatchObject({ error: "pending_commit" });
          expect(await s.claim("extra")).toMatchObject({ error: "pending_commit" });
          expect(await commitWork(sqlite, s.options, s.work.plan(prior))).toMatchObject({
            error: "pending_commit",
          });
          expect(await upgradeControlQueue(sqlite, s.options)).toMatchObject({
            error: "pending_commit",
          });
        }
        if (logComplete) {
          // Same millisecond as verification. The durable accepted bytes decide recovery.
          s.revoke();
          await unlink(s.path);
        }
        const restart = mustOk(await s.restart());
        expect(restart.kind).toBe(!writing ? "ready" : logComplete ? "completed" : "discarded");
        expect(restart.works).toStrictEqual(prior.works);
        if (!logComplete) {
          expect(mustOk(await s.find())).toBeNull();
          expect(await readFile(s.log)).toEqual(before);
          expect(s.counts()).toEqual(rows(replay ? 1 : 0));
          expect(mustOk(await s.claim())).toMatchObject({ kind });
        } else expect(await readFile(s.log)).toEqual(after);
        const receipt = mustOk(await s.find());
        expect(receipt).toMatchObject({ kind, requestId: "ctl_Check" });
        if (intent && logComplete) expect(receipt?.eventId).toBe(intent.id);
        expect(s.counts()).toEqual(finished);
        expect(mustOk(await s.restart()).kind).toBe("ready");
        expect(mustOk(await s.find())).toStrictEqual(receipt);
        if (first) expect(mustOk(await s.find("original"))).toStrictEqual(first);
        expect(s.counts()).toEqual(finished);
      },
    );

    it.for([1, 35, -1])(
      kind + " discards only an incomplete matching prefix %#",
      async (n, context) => {
        const s = await claimFixture(context);
        if (replay) mustOk(await s.claim("firstClaim"));
        const before = await readFile(s.log);
        await interrupt(s, "after intent");
        const intent = pending(s);
        await appendFile(s.log, intent.bytes.subarray(0, n));
        s.revoke();
        expect(mustOk(await s.restart()).kind).toBe("discarded");
        expect(await readFile(s.log)).toEqual(before);
        expect(mustOk(await s.claim())).toEqual({ kind: "unclaimed", reason: "revoked_key" });
        expect(s.counts()).toEqual(rows(replay ? 1 : 0));
      },
    );
  }

  it("uses the key and one clock reading after the queue transaction has started", async (context) => {
    const s = await claimFixture(context);
    let entered = false,
      calls = 0;
    class Delayed extends sqlite.DatabaseSync {
      override exec(sql: string) {
        super.exec(sql);
        if (sql === "BEGIN IMMEDIATE") entered = true;
      }
    }
    const late = at(new Date(Date.parse(now) + 30001).toISOString());
    const result = await claimCancellation(
      { DatabaseSync: Delayed },
      s.options,
      {
        ...s.settings,
        clock: () => {
          calls++;
          return entered ? late : now;
        },
      },
      "late",
      s.body,
    );
    expect(entered).toBe(true);
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: true, value: { kind: "unclaimed", reason: "clock_skew" } });
    expect(s.counts()).toEqual(rows());
    class Revoked extends sqlite.DatabaseSync {
      override exec(sql: string) {
        if (sql === "BEGIN IMMEDIATE") s.revoke();
        super.exec(sql);
      }
    }
    expect(
      await claimCancellation({ DatabaseSync: Revoked }, s.options, s.settings, "revoked", s.body),
    ).toMatchObject({ value: { kind: "unclaimed", reason: "revoked_key" } });
    expect(s.counts()).toEqual(rows());
  });

  it("serializes a racing external submission across the append and final nonce insert", async (context) => {
    const s = await claimFixture(context);
    let collision;
    const result = await claimCancellation(sqlite, s.options, s.settings, "first", s.body, {
      async write(file, bytes, offset) {
        expect(s.counts()).toEqual(rows(0, 0, 1));
        collision = await s.claim("second");
        return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
      },
      sync: (file) => file.sync(),
    });
    expect(collision).toEqual({ ok: false, error: "writer_busy" });
    expect(mustOk(result)).toMatchObject({ kind: "accepted" });
    expect(mustOk(await s.claim("second"))).toMatchObject({ kind: "refused" });
    expect(s.counts()).toEqual(rows(1, 1));
  });

  it.for(["write", "sync"])(
    "holds an uncertain %s instead of accepting a second time",
    async (point, context) => {
      const s = await claimFixture(context);
      const result = await claimCancellation(sqlite, s.options, s.settings, "first", s.body, {
        async write(file, bytes, offset) {
          if (point === "write") return 0;
          return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
        },
        async sync() {
          throw new Error("fixture stopped during flush");
        },
      });
      const error = point === "write" ? "log_io_uncertain" : "log_unflushable";
      expect(result).toMatchObject({ ok: false, error });
      expect(await s.restart()).toMatchObject({ error });
      expect(await s.claim("other")).toMatchObject({ error });
      expect(s.counts()).toEqual(rows(0, 0, 1));
    },
  );

  it.for(["write", "sync"] as const)(
    "detects erasure of a durable %s hold",
    async (point, context) => {
      const s = await claimFixture(context);
      const result = await claimCancellation(sqlite, s.options, s.settings, "first", s.body, {
        async write(file, bytes, offset) {
          if (point === "write") {
            await file.write(bytes, offset, 17, null);
            throw new Error("partial write");
          }
          return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
        },
        async sync() {
          throw new Error("interrupted sync");
        },
      });
      const error = point === "write" ? "log_io_uncertain" : "log_unflushable";
      expect(result).toEqual({ ok: false, error });
      const prior = await readFile(s.log);
      expect(await s.restart()).toMatchObject({ error });
      s.change("UPDATE main.commit_intents SET log_failure=NULL");
      expect(await s.restart()).toMatchObject({ error: "store_set_diverged" });
      expect(await s.claim("other")).toMatchObject({ error: "store_set_diverged" });
      expect(await readFile(s.log)).toEqual(prior);
      expect(s.counts()).toEqual(rows(0, 0, 1));
    },
  );

  it.for([
    "partial",
    "complete",
    "lost write hold",
    "lost flush hold",
    "repeat flush failure",
  ] as const)(
    "returns a separate error when the log and the hold both report failure %s",
    async (point, context) => {
      const s = await claimFixture(context);
      const partial = point === "partial" || point === "lost write hold";
      const durable = point === "lost write hold" || point === "lost flush hold";
      const prior = await readFile(s.log);
      let hit = false;
      class Unconfirmed extends sqlite.DatabaseSync {
        private holding = false;
        override prepare(sql: string) {
          if (sql.includes("UPDATE main.commit_intents SET log_failure")) this.holding = true;
          return super.prepare(sql);
        }
        override exec(sql: string) {
          if (sql === "COMMIT" && this.holding) {
            hit = true;
            if (durable) super.exec(sql);
            throw new Error("private database detail");
          }
          super.exec(sql);
        }
      }
      const result = await claimCancellation(
        { DatabaseSync: Unconfirmed },
        s.options,
        s.settings,
        "first",
        s.body,
        {
          async write(file, bytes, offset) {
            if (partial) {
              await file.write(bytes, offset, 17, null);
              throw new Error("private write detail");
            }
            return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
          },
          async sync() {
            throw new Error("private flush detail");
          },
        },
      );
      expect(hit).toBe(true);
      expect(result).toEqual({
        ok: false,
        error: partial ? "log_write_hold_unconfirmed" : "log_flush_hold_unconfirmed",
      });
      expect(s.counts()).toEqual(rows(0, 0, 1));
      const intent = pending(s);
      const logged = Buffer.concat([prior, partial ? intent.bytes.subarray(0, 17) : intent.bytes]);
      expect(await readFile(s.log)).toEqual(logged);
      const failure = partial ? "log_io_uncertain" : "log_unflushable";
      expect(await s.claim("other")).toMatchObject({ error: durable ? failure : "pending_commit" });
      let syncs = 0,
        writes = 0;
      const repaired = await recoverWorkStore(sqlite, s.options, {
        async write() {
          writes++;
          return 0;
        },
        async sync(file) {
          syncs++;
          if (point === "repeat flush failure") throw new Error("still unflushable");
          await file.sync();
        },
      });
      expect(writes).toBe(0);
      expect(syncs).toBe(durable ? 0 : 1);
      if (durable || point === "repeat flush failure") {
        expect(repaired).toMatchObject({ error: failure });
        expect(await s.restart()).toMatchObject({ error: failure });
        expect(await readFile(s.log)).toEqual(logged);
        expect(s.counts()).toEqual(rows(0, 0, 1));
      } else {
        expect(mustOk(repaired).kind).toBe(partial ? "discarded" : "completed");
        expect(await readFile(s.log)).toEqual(partial ? prior : logged);
        expect(s.counts()).toEqual(rows(partial ? 0 : 1));
        expect(mustOk(await s.find())?.eventId).toBe(partial ? undefined : intent.id);
      }
    },
  );

  for (const version of [2, 3, "3 with claims"]) {
    it.for(["write", "sync"])(
      "retains the ordinary work error and warning on queue " +
        version +
        " after failed %s and hold",
      async (point, context) => {
        const claims = version === "3 with claims" ? await claimFixture(context) : null;
        const s = claims ?? (await workStore(context));
        if (version === 3) mustOk(await upgradeControlQueue(sqlite, s.options));
        const first = claims && mustOk(await claims.claim());
        const replay = claims && mustOk(await claims.claim("replay"));
        const basis = await s.read();
        const creation = claims ? claims.work.plan(basis) : newWork(basis).creation;
        class CannotHold extends sqlite.DatabaseSync {
          override prepare(sql: string) {
            if (sql.includes("UPDATE main.commit_intents SET log_failure"))
              throw new Error("private storage detail");
            return super.prepare(sql);
          }
        }
        const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const result = await commitWork({ DatabaseSync: CannotHold }, s.options, creation, {
            async write(file, bytes, offset) {
              if (point === "write") return 0;
              return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
            },
            async sync() {
              throw new Error("private flush detail");
            },
          });
          expect(result).toEqual({
            ok: false,
            error: point === "write" ? "log_io_uncertain" : "log_unflushable",
          });
          expect(warning.mock.calls).toEqual([["workflow_work_log_hold_failed"]]);
        } finally {
          warning.mockRestore();
        }
        expect(await readWorkStore(sqlite, s.options)).toMatchObject({ error: "pending_commit" });
        const repaired = mustOk(await recoverWorkStore(sqlite, s.options));
        expect(repaired.kind).toBe(point === "write" ? "discarded" : "completed");
        if (claims) {
          expect(repaired.works).toEqual([
            point === "write" ? claims.work.created : claims.work.planned,
          ]);
          expect(mustOk(await claims.find())).toStrictEqual(first);
          expect(mustOk(await claims.find("replay"))).toStrictEqual(replay);
          expect(claims.counts()).toEqual(rows(1, 1));
        } else expect(repaired.works).toHaveLength(point === "write" ? 0 : 1);
      },
    );
  }

  it("checks capacity, refusal bytes and new event IDs before opening an intent", async (context) => {
    const s = await claimFixture(context);
    expect(
      await claimCancellation(
        sqlite,
        { ...s.options, maxAppendBytes: 10 },
        s.settings,
        "first",
        s.body,
      ),
    ).toMatchObject({ error: "append_limit" });
    expect(s.counts()).toEqual(rows());
    const first = mustOk(await s.claim("first", s.body, { ids: makeSeqIds("First") }));
    const before = await readFile(s.log);
    expect(await s.claim("other", s.body, { maxRefusalBytes: 1 })).toMatchObject({
      error: "refusal_bytes_exceeded",
    });
    expect(await s.claim("other", s.body, { ids: makeSeqIds("First") })).toMatchObject({
      error: "repeated_commit_id",
    });
    if (first.kind !== "accepted") throw new Error("missing acceptance");
    const unique = makeSeqIds("Distinct");
    expect(
      await s.claim("other", s.body, {
        ids: {
          next(kind) {
            return kind === "event" ? first.eventId : unique.next(kind);
          },
        },
      }),
    ).toMatchObject({ error: "duplicate_event_id" });
    expect(s.counts()).toEqual(rows(1));
    expect(mustOk(await s.find())).toStrictEqual(first);
    expect(await readFile(s.log)).toEqual(before);
  });

  it.for([
    "UPDATE control_submissions SET delivery='collected'",
    "UPDATE control_submissions SET submission_id='unexpected' WHERE kind='original'",
    "UPDATE control_nonces SET nonce='another_value_01'",
    "UPDATE control_nonce_windows SET retain_through_ms=retain_through_ms+1",
    "UPDATE queue_meta SET control_sha256=NULL",
    "UPDATE control_submissions SET event_id='evt_Unknown' WHERE kind='replay'",
    "DELETE FROM control_submissions WHERE kind='replay'",
    "DELETE FROM control_nonce_windows",
    "DELETE FROM control_nonces",
    "DELETE FROM control_keys",
    "UPDATE control_keys SET restore_key_id=key_id",
    "INSERT INTO control_nonces VALUES ('Example_key','another_nonce_02','ctl_Another','bad')",
    "UPDATE control_nonces SET consumed_at='2026-12-11T23:59:59.999Z'",
    "UPDATE control_nonces SET request_id=printf('%070000d',1)",
  ])("does not recreate lost or changed queue evidence %#", async (sql, context) => {
    const s = await claimFixture(context);
    mustOk(await s.claim());
    mustOk(await s.claim("replay"));
    const before = await readFile(s.log);
    s.change("PRAGMA foreign_keys=OFF;" + sql);
    expect(await s.find()).toMatchObject(failed);
    expect(await s.claim("next")).toMatchObject(failed);
    expect(await readWorkStore(sqlite, s.options)).toMatchObject(failed);
    expect(await s.restart()).toMatchObject(failed);
    expect(await readFile(s.log)).toEqual(before);
  });

  it.for([
    "UPDATE control_nonces SET request_id='ctl_Strange'",
    "UPDATE control_nonces SET consumed_at='2026-12-11T23:59:59.999Z'",
    "DELETE FROM control_submissions WHERE kind='replay'",
    "UPDATE control_submissions SET event_id='evt_Other' WHERE kind='replay'",
    "DELETE FROM control_nonce_windows; DELETE FROM control_nonces; DELETE FROM control_submissions",
  ])(
    "compares event contents and counts even when a changed digest matches %#",
    async (sql, context) => {
      const s = await claimFixture(context);
      mustOk(await s.claim());
      mustOk(await s.claim("replay"));
      database(
        s.queue,
        (db) => {
          db.exec("BEGIN IMMEDIATE");
          db.exec(sql);
          db.prepare("UPDATE queue_meta SET control_sha256=?").run(controlDigest(db));
          db.exec("COMMIT");
        },
        false,
      );
      expect(await s.restart()).toMatchObject(failed);
      expect(await s.find()).toMatchObject(failed);
    },
  );

  it.for([
    "UPDATE commit_intents SET event_id='evt_other'",
    "UPDATE commit_intents SET events_json='{}'",
    "UPDATE commit_intents SET preconditions_json='{}'",
    "UPDATE commit_intents SET mutations_json='{\"receipt\":null}'",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.skewMs',0)",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.submissionId','other')",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.nonce','differentValue002')",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.target','wrk_Wrong')",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.requestedAt','invalid')",
    "UPDATE commit_intents SET mutations_json=json_set(mutations_json,'$.claim.extra','unknown')",
    "UPDATE commit_intents SET prepared_log=x'2A'",
  ])("refuses inconsistent durable control intentions %#", async (sql, context) => {
    const s = await claimFixture(context);
    await interrupt(s, "during projection");
    const before = await readFile(s.log);
    s.change(sql);
    expect(await s.restart()).toMatchObject(failed);
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(await readFile(s.log)).toEqual(before);
  });

  it.for(["nonce", "submissionId", "replay"] as const)(
    "detects a rewritten intent and matching inline hash with separate queue evidence %s",
    async (field, context) => {
      const s = await claimFixture(context);
      const replay = field === "replay";
      if (replay) mustOk(await s.claim("original"));
      await interrupt(s, "during projection");
      const before = await readFile(s.log);
      const changes = pending(s).mutation;
      if (typeof changes !== "string") throw new Error("missing mutation");
      const modified =
        field === "nonce"
          ? changes.replace("example_value_001", "example_value_002")
          : changes.replace('"submissionId":"first"', '"submissionId":"other"');
      expect(modified).not.toBe(changes);
      database(
        s.queue,
        (db) => {
          const hash = createHash("sha256").update(modified).digest("hex");
          db.prepare(
            "UPDATE commit_intents SET mutations_json=?, preconditions_json=json_set(preconditions_json,'$.mutationSha256',?)",
          ).run(modified, hash);
        },
        false,
      );
      expect(await s.restart()).toMatchObject({ ok: false, error: "store_set_diverged" });
      expect(s.counts()).toEqual(rows(replay ? 1 : 0, 0, 1));
      expect(await readFile(s.log)).toEqual(before);
    },
  );

  it.for(["append", "recover"] as const)(
    "does not let a writer use the cancellation codec without a matching durable intent %s",
    async (action, context) => {
      const s = await claimFixture(context);
      const { anchor } = await s.read();
      const before = await readFile(s.log);
      await interrupt(s, "after intent");
      const original = pending(s).bytes;
      const altered = Buffer.from(original.toString().replace("ctl_Check", "ctl_Other"));
      expect(altered).not.toEqual(original);
      const db = openWorkflowDatabase(sqlite, s.queue, { readOnly: true });
      try {
        const check = (bytes: Buffer, queue?: typeof db) =>
          withEventLogWriter(s.options, async (writer) =>
            action === "append"
              ? (await writer.appendPrepared(bytes, anchor, queue)).ok
              : (await writer.recoverOrdinaryCommit(bytes, anchor, queue)).ok,
          );
        expect(mustOk(await check(original))).toBe(false);
        expect(mustOk(await check(altered, db))).toBe(false);
        expect(mustOk(await s.restart()).kind).toBe("discarded");
        expect(mustOk(await check(original, db))).toBe(false);
      } finally {
        db.close();
      }
      expect(await readFile(s.log)).toEqual(before);
      expect(s.counts()).toEqual(rows());
    },
  );

  it.for(["replaced", "temporary", "different bytes"] as const)(
    "requires an active named queue with the exact durable intent %s",
    async (point, context) => {
      const s = await claimFixture(context);
      const { anchor } = await s.read();
      const before = await readFile(s.log);
      await interrupt(s, "after intent");
      const original = pending(s).bytes;
      const old = s.queue + ".pinned";
      const paths = await observePaths(s.options);
      await withDatabase(
        sqlite,
        paths,
        await inspectDatabase(paths, s.queue),
        false,
        async (db) => {
          if (point === "temporary") {
            db.exec(`CREATE TEMP TABLE commit_intents AS
            SELECT singleton,commit_id,event_id,created_at,events_json,mutations_json,
            preconditions_json,prepared_log,log_failure FROM main.commit_intents;
            DELETE FROM main.commit_intents;
            UPDATE main.queue_meta SET control_sha256=NULL`);
          }
          const bytes =
            point === "different bytes"
              ? Buffer.from(original.toString().replace("ctl_Check", "ctl_Other"))
              : original;
          if (point === "replaced") await rename(s.queue, old);
          try {
            if (point === "replaced") await copyFile(old, s.queue);
            const result = await withEventLogWriter(s.options, (writer) =>
              writer.appendPrepared(bytes, anchor, db),
            );
            expect(mustOk(result)).toEqual({ ok: false, error: "invalid_commit" });
          } finally {
            if (point === "replaced") await rename(old, s.queue);
          }
        },
      );
      expect(await readFile(s.log)).toEqual(before);
      expect(mustOk(await s.restart()).kind).toBe(point === "temporary" ? "ready" : "discarded");
      expect(s.counts()).toEqual(rows());
    },
  );

  it("refuses an unrelated key in an otherwise consistent replay history", async (context) => {
    const s = await claimFixture(context);
    mustOk(await s.claim());
    mustOk(await s.claim("again"));
    const log = await readFile(s.log, "utf8");
    const last = log.lastIndexOf("Example_key");
    expect(last).toBeGreaterThan(log.indexOf("Example_key"));
    const altered = Buffer.from(
      log.slice(0, last) + log.slice(last).replace("Example_key", "Other_key"),
    );
    const history = readHistory(altered, s.options.projectId, s.options.storeSetId, "claims");
    database(s.queue, (db) => {
      db.exec("BEGIN");
      try {
        expect(() => controlDigest(db, history)).toThrow("store_set_diverged");
      } finally {
        db.exec("ROLLBACK");
      }
    });
  });

  it("keeps the intent if a unique nonce insert fails after the log", async (context) => {
    const s = await claimFixture(context);
    class Collision extends sqlite.DatabaseSync {
      override prepare(sql: string) {
        if (sql.includes("INSERT INTO main.control_nonces"))
          this.exec(
            "INSERT INTO control_nonces VALUES('Example_key','example_value_001','ctl_Other','2026-12-12T00:00:00.000Z')",
          );
        return super.prepare(sql);
      }
    }
    expect(
      await claimCancellation({ DatabaseSync: Collision }, s.options, s.settings, "first", s.body),
    ).toMatchObject(failed);
    const id = pending(s).id;
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(mustOk(await s.restart()).kind).toBe("completed");
    expect(mustOk(await s.find())).toMatchObject({ kind: "accepted", eventId: id });
    expect(s.counts()).toEqual(rows(1));
  });
  it("rejects an unexplained tail without truncating it", async (context) => {
    const s = await claimFixture(context);
    await interrupt(s, "after intent");
    await appendFile(s.log, "wrong");
    const before = await readFile(s.log);
    expect(await s.restart()).toMatchObject(failed);
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(await readFile(s.log)).toEqual(before);
  });
  it("rebuilds the observations from a missing projection without replaying claims", async (context) => {
    const s = await claimFixture(context);
    const receipt = mustOk(await s.claim());
    const refusal = mustOk(await s.claim("duplicate"));
    const prior = await s.read();
    for (const suffix of ["", "-wal", "-shm"]) {
      const path = s.projection + suffix;
      await rename(path, path + ".old").catch((e: unknown) => {
        if (!suffix || !(e instanceof Error) || !("code" in e) || e.code !== "ENOENT") throw e;
      });
    }
    expect(await s.find()).toMatchObject(failed);
    expect(mustOk(await s.restart()).works).toEqual(prior.works);
    expect(mustOk(await s.find())).toStrictEqual(receipt);
    expect(mustOk(await s.find("duplicate"))).toStrictEqual(refusal);
    expect(s.counts()).toEqual(rows(1, 1));
  });
});
