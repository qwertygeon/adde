import { createHash } from "node:crypto";
import {
  appendFile,
  copyFile,
  readFile,
  rename,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { EventLogFileIo } from "../../src/workflow/storage/event-log-file.js";
import { readHistory, readQueueHistory } from "../../src/workflow/storage/work-history.js";
import { lookupStoredCancellation } from "../../src/workflow/storage/control-settlement.js";
import { readWorkStore, recoverWorkStore } from "../../src/workflow/storage/work-store.js";
import { mustOk } from "./domain/helpers/fixtures.js";
import { rows } from "./helpers/control-claim.js";
import { database, sqlite } from "./helpers/control-store.js";
import { settlementFixture, type SettlementFixture } from "./helpers/settlement.js";

const steps = ["effect", "completion"] as const;
type Step = (typeof steps)[number];
const stages = [
  "before intent",
  "after intent",
  "during projection",
  "after projection",
  "before confirmation",
  "after confirmation",
] as const;
type Stage = (typeof stages)[number];
const unavailable = { kind: "unavailable" };
const failed = { ok: false };

function interruption(step: Step, at: Stage) {
  let started = 0;
  let hit = false;
  function stop() {
    hit = true;
    throw Error("fixture interruption");
  }
  class Interrupted extends sqlite.DatabaseSync {
    private stage: "intent" | "projection" | "confirmation" | null = null;
    override prepare(sql: string) {
      if (sql.includes("INSERT INTO main.commit_intents")) {
        started++;
        this.stage = "intent";
      }
      if (sql.includes("INSERT INTO event_observations")) {
        this.stage = "projection";
        if (this.selected() && at === "during projection") stop();
      }
      if (sql.includes("UPDATE main.queue_meta SET last_applied_event_id="))
        this.stage = "confirmation";
      return super.prepare(sql);
    }
    private selected() {
      return started === (step === "effect" ? 1 : 2);
    }
    override exec(sql: string) {
      const target = sql === "COMMIT" && this.stage && this.selected();
      if (target && "before " + this.stage === at) stop();
      super.exec(sql);
      if (target && "after " + this.stage === at) stop();
    }
  }
  return { engine: { DatabaseSync: Interrupted }, hit: () => hit };
}
async function interrupt(s: SettlementFixture, step: Step, at: Stage, submissionId = "first") {
  const point = interruption(step, at);
  const result = await s.settle(submissionId, {}, point.engine);
  expect(point.hit()).toBe(true);
  expect(result).toMatchObject(failed);
}
function intent(s: SettlementFixture) {
  const row = s.pending();
  if (!row || !(row["prepared_log"] instanceof Uint8Array)) throw Error("missing intent");
  return { id: row["event_id"], commit: row["commit_id"], bytes: Buffer.from(row["prepared_log"]) };
}
async function checkOnce(s: SettlementFixture) {
  const result = mustOk(await s.settle());
  const history = await s.history();
  const effects = history.events.filter((e) => e.type === "work_canceled");
  const completed = history.events.filter((e) => e.type === "control_request_completed");
  expect(effects).toHaveLength(1);
  expect(completed).toHaveLength(1);
  expect(result).toMatchObject({
    eventId: completed[0]?.id,
    outcome: { kind: "succeeded", commitId: effects[0]?.commit.id },
  });
  const bytes = await s.logBytes();
  expect(mustOk(await s.restart()).kind).toBe("ready");
  expect(await s.lookup()).toStrictEqual({ kind: "found", response: result });
  expect(mustOk(await s.settle())).toStrictEqual(result);
  expect(await s.logBytes()).toEqual(bytes);
  expect(s.counts()).toEqual(rows(1));
  return { effects, completed, result };
}

for (const step of steps) {
  describe("recovering the cancellation " + step, () => {
    it.for(stages)("restarts %s with no double execution", async (stage, t) => {
      const s = await settlementFixture(t);
      const digest = s.digest();
      await interrupt(s, step, stage);
      const pending = stage !== "before intent" && stage !== "after confirmation";
      const written = pending && stage !== "after intent";
      const prepared = pending ? intent(s) : null;
      const bytes = await s.logBytes();
      expect(s.counts()).toEqual(rows(1, 0, pending ? 1 : 0));
      if (pending) {
        expect(s.digest()).not.toEqual(digest);
        expect(await s.settle()).toMatchObject({ error: "pending_commit" });
        expect(await readWorkStore(sqlite, s.options)).toMatchObject({ error: "pending_commit" });
      }
      const confirmed = step === "completion" && stage === "after confirmation";
      expect((await s.lookup()).kind).toBe(confirmed ? "found" : "unavailable");
      expect(await s.logBytes()).toEqual(bytes);
      const restart = mustOk(await s.restart());
      expect(restart.kind).toBe(!pending ? "ready" : written ? "completed" : "discarded");
      expect(s.digest()).toEqual(digest);
      expect(await s.logBytes()).toEqual(bytes);
      const applied = step === "completion" || written || stage === "after confirmation";
      expect(restart.works[0]?.work.state).toBe(applied ? "CANCELED" : "DRAFT");
      const { effects, completed } = await checkOnce(s);
      const event = (step === "effect" ? effects : completed)[0];
      if (written) {
        expect(event?.id).toBe(prepared?.id);
        expect(event?.commit.id).toBe(prepared?.commit);
        expect(bytes.subarray(-Number(prepared?.bytes.length))).toEqual(prepared?.bytes);
      }
    });
    it("discards only a matching partial last line and keeps the earlier commits", async (t) => {
      const s = await settlementFixture(t);
      await interrupt(s, step, "after intent");
      const before = await s.logBytes();
      const prepared = intent(s);
      await appendFile(s.log, prepared.bytes.subarray(0, -1));
      expect(await s.settle()).toMatchObject({ error: "pending_commit" });
      expect(mustOk(await s.restart()).kind).toBe("discarded");
      expect(await s.logBytes()).toEqual(before);
      await checkOnce(s);
    });
    it.for([
      "mismatch",
      "mutation",
      "precondition",
      "lost intent",
      "binding",
      "wrong set",
      "digest",
    ])("stops on %s without erasing evidence", async (point, t) => {
      const s = await settlementFixture(t);
      await interrupt(s, step, "after intent");
      switch (point) {
        case "mismatch":
          await appendFile(s.log, Buffer.from("bad"));
          break;
        case "mutation":
          s.change('UPDATE commit_intents SET mutations_json=\'{"settlement":"evt_wrong"}\'');
          break;
        case "precondition":
          s.change("UPDATE commit_intents SET preconditions_json='{}'");
          break;
        case "lost intent":
          s.change("DELETE FROM commit_intents");
          break;
        case "binding":
          s.change("UPDATE control_submissions SET submission_id='different'");
          break;
        case "wrong set":
          s.change("UPDATE queue_meta SET store_set_id='other'");
          break;
        case "digest":
          s.change("UPDATE queue_meta SET control_sha256=NULL");
          break;
      }
      const bytes = await s.logBytes();
      const pending = s.pending();
      expect(await s.restart()).toMatchObject(failed);
      expect(await s.settle()).toMatchObject(failed);
      expect(await s.logBytes()).toEqual(bytes);
      expect(s.pending()).toEqual(pending);
    });
  });
}

function failLog(step: Step, point: "partial" | "flush"): EventLogFileIo {
  let count = 0;
  const selected = () => count === (step === "effect" ? 1 : 2);
  return {
    async write(file, bytes, offset) {
      if (offset === 0) count++;
      if (selected() && point === "partial") {
        await file.write(bytes, offset, 17, null);
        throw Error("private write detail");
      }
      return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
    },
    async sync(file) {
      if (selected() && point === "flush") throw Error("private flush detail");
      await file.sync();
    },
  };
}
for (const step of steps) {
  describe("holding a failed " + step, () => {
    it.for(["partial", "flush"] as const)("does not erase a durable %s hold", async (point, t) => {
      const s = await settlementFixture(t);
      const error = point === "partial" ? "log_io_uncertain" : "log_unflushable";
      expect(await s.settle("first", {}, sqlite, failLog(step, point))).toStrictEqual({
        ok: false,
        error,
      });
      const bytes = await s.logBytes();
      expect(s.pending()?.["log_failure"]).toBe(error);
      expect(await s.settle()).toMatchObject({ error });
      expect(await s.restart()).toMatchObject({ error });
      expect(await s.logBytes()).toEqual(bytes);
      s.change("UPDATE commit_intents SET log_failure=NULL");
      expect(await s.restart()).toMatchObject({ error: "store_set_diverged" });
      expect(await s.logBytes()).toEqual(bytes);
    });
    for (const committed of [false, true]) {
      it.for(["partial", "flush"] as const)(
        "distinguishes log and hold failure on %s with hold committed " + committed,
        async (point, t) => {
          const s = await settlementFixture(t);
          let hit = false;
          class CannotConfirm extends sqlite.DatabaseSync {
            private holding = false;
            override prepare(sql: string) {
              if (sql.includes("UPDATE main.commit_intents SET log_failure")) this.holding = true;
              return super.prepare(sql);
            }
            override exec(sql: string) {
              if (this.holding && sql === "COMMIT") {
                hit = true;
                if (committed) super.exec(sql);
                throw Error("private database detail");
              }
              super.exec(sql);
            }
          }
          const result = await s.settle(
            "first",
            {},
            { DatabaseSync: CannotConfirm },
            failLog(step, point),
          );
          expect(hit).toBe(true);
          expect(result).toStrictEqual({
            ok: false,
            error:
              point === "partial" ? "log_write_hold_unconfirmed" : "log_flush_hold_unconfirmed",
          });
          const bytes = await s.logBytes();
          const failure = point === "partial" ? "log_io_uncertain" : "log_unflushable";
          expect(await s.settle()).toMatchObject({ error: committed ? failure : "pending_commit" });
          expect(await s.logBytes()).toEqual(bytes);
          let syncs = 0;
          const restarted = await recoverWorkStore(sqlite, s.options, {
            async write() {
              throw Error("no write expected");
            },
            async sync(file) {
              syncs++;
              await file.sync();
            },
          });
          expect(syncs).toBe(committed ? 0 : 1);
          if (committed) {
            expect(restarted).toMatchObject({ error: failure });
            expect(await s.restart()).toMatchObject({ error: failure });
            expect(await s.logBytes()).toEqual(bytes);
          } else {
            expect(mustOk(restarted).kind).toBe(point === "partial" ? "discarded" : "completed");
            await checkOnce(s);
          }
        },
      );
    }
  });
}

describe("verified cancellation and completion boundaries", () => {
  it("leaves a confirmed cancellation intact when its completion exceeds the remaining segment capacity", async (t) => {
    const s = await settlementFixture(t);
    const start = await s.logBytes();
    await interrupt(s, "effect", "after intent");
    const n = intent(s).bytes.length;
    expect(mustOk(await s.restart()).kind).toBe("discarded");
    const short = { ...s.options, maxSegmentBytes: start.length + n, maxAppendBytes: n };
    expect(await s.settle("first", {}, sqlite, undefined, short)).toMatchObject({
      error: "append_limit",
    });
    const bytes = await s.logBytes();
    expect(bytes.length).toBe(short.maxSegmentBytes);
    expect((await s.read()).works[0]?.work.state).toBe("CANCELED");
    expect(s.pending()).toBeUndefined();
    expect(await s.lookup()).toEqual(unavailable);
    expect(await s.settle("first", {}, sqlite, undefined, short)).toMatchObject({
      error: "append_limit",
    });
    expect(await s.logBytes()).toEqual(bytes);
    await checkOnce(s);
  });
  it("does not retry the effect if the next ID is missing after the first commit", async (t) => {
    const s = await settlementFixture(t);
    let calls = 0;
    const ids = {
      next(kind: Parameters<typeof s.policy.deps.ids.next>[0]) {
        if (++calls === 3) throw Error("completion unavailable");
        return s.policy.deps.ids.next(kind);
      },
    };
    expect(await s.settle("first", { deps: { ...s.policy.deps, ids } })).toMatchObject(failed);
    expect(calls).toBe(3);
    expect(s.pending()).toBeUndefined();
    expect((await s.history()).events.at(-1)?.type).toBe("work_canceled");
    expect(await s.lookup()).toEqual(unavailable);
    await checkOnce(s);
  });
  it("uses the strict queue policy for stale effects and mismatched revision evidence", async (t) => {
    const s = await settlementFixture(t);
    await s.plan();
    const before = await s.logBytes();
    mustOk(await s.settle());
    const history = await s.history();
    const last = history.events.at(-1);
    if (last?.type !== "control_request_completed") throw Error("expected outcome");
    const envelope = (event: unknown) =>
      Buffer.concat([before, Buffer.from(JSON.stringify(event) + "\n")]);
    for (const mismatch of [
      { expectedRevision: 0, observedRevision: 2 },
      { expectedRevision: 0, observedRevision: 1 },
    ]) {
      const changed = envelope({
        ...last,
        payload: { v: 1, outcome: { kind: "rejected", code: "revision_mismatch", ...mismatch } },
      });
      expect(
        readHistory(changed, s.base.projectId, s.base.storeSetId, "with_cancellations")
          .cancellations.accepted.size,
      ).toBe(1);
      expect(() => readQueueHistory(changed, s.base)).toThrow("invalid_work_state");
    }
    const wrongFailure = envelope({
      ...last,
      payload: {
        v: 1,
        outcome: {
          kind: "failed",
          code: "commit_id_allocation_failed",
          stage: "before_work_commit",
        },
      },
    });
    expect(() => readQueueHistory(wrongFailure, s.base)).toThrow("invalid_work_state");
    mustOk(await s.claim("new", s.sign({ nonce: "different_number_125" })));
    mustOk(await s.settle("new"));
    const effect = (await s.history()).events.at(-2);
    if (effect?.type !== "work_canceled") throw Error("missing effect");
    const stale = envelope({ ...effect, causationId: s.first.eventId });
    expect(
      readHistory(stale, s.base.projectId, s.base.storeSetId, "with_cancellations").works.get(
        s.target,
      )?.aggregate.work.state,
    ).toBe("CANCELED");
    expect(() => readQueueHistory(stale, s.base)).toThrow("invalid_work_state");
  });
  it.for(["after intent", "after projection"] as const)(
    "finds the original during a later interruption %s without observing an unconfirmed completion",
    async (stage, t) => {
      const s = await settlementFixture(t);
      const first = mustOk(await s.settle());
      const before = await s.logBytes();
      // The second acceptance uses an independent key-scoped nonce and gets a terminal rejection.
      const second = mustOk(
        await s.claim("later", s.sign({ id: "ctl_Later", nonce: "different_number_122" })),
      );
      if (second.kind !== "accepted") throw Error("expected second request");
      await interrupt(s, "effect", stage, "later");
      const bytes = await s.logBytes();
      const pending = s.pending();
      expect(bytes.length).toBeGreaterThan(before.length);
      expect(await readWorkStore(sqlite, s.options)).toMatchObject({ error: "pending_commit" });
      expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
      expect(
        await lookupStoredCancellation(
          sqlite,
          s.options,
          { ...s.query, requestId: second.requestId },
          () => true,
        ),
      ).toEqual(unavailable);
      expect(s.pending()).toEqual(pending);
      expect(await s.logBytes()).toEqual(bytes);
      mustOk(await s.restart());
      expect(mustOk(await s.settle("later"))?.outcome).toEqual({
        kind: "rejected",
        code: "terminal_subject",
      });
      expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
    },
  );
  it("limits a read to the confirmed bytes even with an unreadable trailing segment", async (t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    const bytes = await s.logBytes();
    await appendFile(s.log, Buffer.alloc(s.options.maxSegmentBytes, 255));
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
    expect(await s.restart()).toMatchObject(failed);
    expect((await s.logBytes()).length).toBe(bytes.length + s.options.maxSegmentBytes);
  });
  it.for([
    "queue id",
    "cursor",
    "truncation",
    "identity",
    "wrong bytes",
    "new hash",
    "restore",
    "projection",
  ])("checks confirmed evidence independently of the projection for %s", async (point, t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    const bytes = await s.logBytes();
    if (point === "queue id") s.change("UPDATE queue_meta SET last_applied_event_id='evt_other'");
    if (point === "cursor") s.change("UPDATE queue_meta SET last_applied_event_position=1");
    if (point === "truncation") await truncate(s.log, bytes.length - 1);
    if (point === "identity") {
      await copyFile(s.log, s.log + ".copy");
      await rename(s.log + ".copy", s.log);
    }
    if (point === "restore")
      s.change("UPDATE queue_meta SET restore_detected_at='2026-12-12T00:05:00.000Z'");
    if (point === "projection")
      database(s.projection, (db) => db.exec("UPDATE works SET title='wrong'"), false);
    if (point === "wrong bytes" || point === "new hash") {
      const altered = Buffer.from(
        bytes.toString("utf8").replace('"kind":"succeeded"', '"kind":"incoherent"'),
      );
      expect(altered.equals(bytes)).toBe(false);
      await writeFile(s.log, altered);
      if (point === "new hash") {
        const digest = createHash("sha256").update(altered).digest("hex");
        database(
          s.queue,
          (db) =>
            db
              .prepare("UPDATE queue_meta SET last_append_sha256=?,last_append_end=?")
              .run(digest, altered.length),
          false,
        );
      }
    }
    expect(await s.lookup()).toStrictEqual(
      point === "projection" ? { kind: "found", response: first } : unavailable,
    );
    expect(await s.settle()).toMatchObject(failed);
  });
  it("keeps an orphaned projection sidecar separate from a fully absent database", async (t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    await s.read();
    await unlink(s.projection);
    await appendFile(s.projection + "-wal", Buffer.alloc(0));
    expect(await s.restart()).toMatchObject({ error: "unsafe_path" });
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
  });
  it("repairs a missing projection using one observed cancellation and a non-mutating completion", async (t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    const before = await s.read();
    const bytes = await readFile(s.log);
    for (const suffix of ["", "-wal", "-shm"]) {
      const path = s.projection + suffix;
      await rename(path, path + ".old").catch((cause: unknown) => {
        if (!suffix || !(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT")
          throw cause;
      });
    }
    const recovered = mustOk(await s.restart());
    expect(recovered.works).toEqual(before.works);
    expect(mustOk(await s.settle())).toStrictEqual(first);
    expect(await readFile(s.log)).toEqual(bytes);
  });
});

describe("startup under lower write capacity", () => {
  it.for(["after intent", "after projection"] as const)(
    "uses the read budget for a previously prepared completion %s",
    async (point, t) => {
      const s = await settlementFixture(t);
      await interrupt(s, "completion", point);
      const saved = intent(s);
      const log = await s.logBytes();
      const smaller = {
        ...s.options,
        maxAppendBytes: 1,
        maxSegmentBytes: 1,
        maxReadSegmentBytes: log.length,
        writeLimits: { maxDepth: 0, maxLineBytes: 1, maxCommitBytes: 1 },
      };
      expect(await s.settle("first", {}, sqlite, undefined, smaller)).toMatchObject({
        error: "pending_commit",
      });
      const restart = mustOk(await recoverWorkStore(sqlite, smaller));
      expect(restart.kind).toBe(point === "after intent" ? "discarded" : "completed");
      expect(await s.logBytes()).toEqual(log);
      const limited = await s.settle("first", {}, sqlite, undefined, smaller);
      if (point === "after intent") {
        expect(limited.ok).toBe(false);
        expect(await s.lookup()).toEqual(unavailable);
      } else {
        const response = mustOk(limited);
        expect(response?.eventId).toBe(saved.id);
        expect(await s.lookup()).toStrictEqual({ kind: "found", response });
      }
      await checkOnce(s);
    },
  );
});

describe("independent bounds on the log and the prepared bytes", () => {
  for (const step of steps) {
    it.for([0, 17])(
      "discards " + step + " with the exact read budget and %i tail bytes",
      async (n, t) => {
        const s = await settlementFixture(t);
        await interrupt(s, step, "after intent");
        const before = await s.logBytes();
        const prepared = intent(s);
        await appendFile(s.log, prepared.bytes.subarray(0, n));
        const bytes = await s.logBytes();
        expect(bytes.length).toBe(before.length + n);
        const budget = {
          ...s.options,
          maxReadSegmentBytes: bytes.length,
          maxAppendBytes: 1,
          maxSegmentBytes: 1,
        };
        const tooSmall = { ...budget, maxReadSegmentBytes: bytes.length - 1 };
        expect(await recoverWorkStore(sqlite, tooSmall)).toMatchObject({ error: "append_limit" });
        expect(intent(s)).toEqual(prepared);
        expect(await s.logBytes()).toEqual(bytes);
        expect(mustOk(await recoverWorkStore(sqlite, budget)).kind).toBe("discarded");
        expect(await s.logBytes()).toEqual(before);
        expect(s.pending()).toBeUndefined();
        expect((await s.settle("first", {}, sqlite, undefined, budget)).ok).toBe(false);
        expect(await s.logBytes()).toEqual(before);
        await checkOnce(s);
      },
    );
    it("rejects an oversized prepared " + step + " without clearing the intent", async (t) => {
      const s = await settlementFixture(t);
      await interrupt(s, step, "after intent");
      const bytes = await s.logBytes();
      const n = bytes.length;
      database(
        s.queue,
        (db) => db.prepare("UPDATE commit_intents SET prepared_log=zeroblob(?)").run(n + 1),
        false,
      );
      expect(
        await recoverWorkStore(sqlite, {
          ...s.options,
          maxReadSegmentBytes: n,
          maxAppendBytes: 1,
          maxSegmentBytes: 1,
        }),
      ).toMatchObject({ error: "invalid_work_state" });
      expect(intent(s).bytes).toHaveLength(n + 1);
      expect(await s.logBytes()).toEqual(bytes);
    });
  }
  it.for(["write", "flush"])(
    "keeps the unconfirmed %s hold when the queue vanishes before the final file check",
    async (point, t) => {
      const s = await settlementFixture(t);
      const logs = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const moved = s.queue + ".moved";
      async function move() {
        await rename(s.queue, moved);
        throw Error("simulated private detail");
      }
      try {
        const result = await s.settle("first", {}, sqlite, {
          async write(file, bytes, offset) {
            if (point === "write") await move();
            return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
          },
          async sync() {
            await move();
          },
        });
        expect(result).toStrictEqual({
          ok: false,
          error: point === "write" ? "log_write_hold_unconfirmed" : "log_flush_hold_unconfirmed",
        });
        expect(logs.mock.calls).toContainEqual([
          "workflow_control_hold_final_check_failed",
          "unsafe_path",
        ]);
        expect(JSON.stringify(logs.mock.calls)).not.toContain("simulated private detail");
        expect((await readFile(moved)).length).toBeGreaterThan(0);
        expect(await s.lookup()).toEqual(unavailable);
      } finally {
        logs.mockRestore();
      }
    },
  );
});
