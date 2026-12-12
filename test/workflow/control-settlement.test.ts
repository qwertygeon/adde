import { readFile, unlink } from "node:fs/promises";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { IdGenerator } from "../../src/workflow/domain/index.js";
import {
  lookupStoredCancellation,
  settleCancellation,
} from "../../src/workflow/storage/control-settlement.js";
import {
  commitWork,
  findWorkSubmission,
  readWorkStore,
} from "../../src/workflow/storage/work-store.js";
import { at, makeSeqIds, mustOk } from "./domain/helpers/fixtures.js";
import { keyId, nonce, rows } from "./helpers/control-claim.js";
import { database, original, projectId, sqlite, workStore } from "./helpers/control-store.js";
import { settings, settlementFixture } from "./helpers/settlement.js";

const unavailable = { kind: "unavailable" };
const denied = { kind: "denied" };
const never = () => {
  throw Error("unexpected execution");
};

describe("authenticated Work cancellation", () => {
  it.for([false, true])(
    "settles a previously accepted request exactly once (planned %s)",
    async (planned, t) => {
      const s = await settlementFixture(t, planned);
      const before = planned ? s.work.planned : s.work.created;
      const revision = before.work.revision + 1;
      const digest = s.digest();
      expect(await s.lookup()).toEqual(unavailable);
      const answer = mustOk(await s.settle());
      const history = await s.history();
      const effect = history.events.at(-2);
      const completion = history.events.at(-1);
      expect(effect).toMatchObject({
        type: "work_canceled",
        workId: s.target,
        causationId: s.first.eventId,
        actorSource: "unknown",
        occurredAt: s.policy.clock(),
        correlationId: before.work.correlationId,
        payload: {
          origin: {
            kind: "control_request",
            actorSource: "unknown",
            controlRequestId: s.first.requestId,
            keyId,
          },
        },
      });
      const outcome = {
        kind: "succeeded",
        state: "CANCELED",
        revision,
        commitId: effect?.commit.id,
      };
      expect(completion).toMatchObject({
        type: "control_request_completed",
        causationId: s.first.eventId,
        payload: { v: 1, outcome },
      });
      expect(effect?.commit.id).not.toBe(completion?.commit.id);
      expect(answer).toStrictEqual({
        v: 1,
        projectId,
        requestId: s.first.requestId,
        type: "control_request_completed",
        eventId: completion?.id,
        outcome,
      });
      expect(s.digest()).toStrictEqual(digest);
      expect(s.counts()).toEqual(rows(1));
      const snapshot = await s.read();
      expect(snapshot.works[0]?.work).toMatchObject({ id: s.target, state: "CANCELED", revision });
      expect(snapshot.works[0]?.commitSeq).toBe(before.commitSeq + 1);
      expect(mustOk(await findWorkSubmission(sqlite, s.options, original))).toEqual({
        kind: "exact",
        receipt: s.work.result.receipt,
      });
      expect(mustOk(await commitWork(sqlite, s.options, s.work.creation))).toMatchObject({
        kind: "replayed",
        receipt: s.work.result.receipt,
      });
      const bytes = await s.logBytes();
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.settle("first", { clock: never }))).toStrictEqual(answer);
      expect(await s.lookup()).toStrictEqual({ kind: "found", response: answer });
      expect(await s.logBytes()).toEqual(bytes);
    },
  );
  it("never executes the original from the replay's binding", async (t) => {
    const s = await settlementFixture(t);
    const second = mustOk(await s.claim("second"));
    if (second.kind !== "refused") throw Error("expected replay");
    const bytes = await s.logBytes();
    const answer = {
      v: 1,
      projectId,
      requestId: s.first.requestId,
      type: "control_request_refused",
      eventId: second.eventId,
      outcome: { code: "nonce_reused" },
    };
    expect(mustOk(await s.settle("second", { clock: never }))).toStrictEqual(answer);
    expect(await s.logBytes()).toEqual(bytes);
    expect(await s.lookup()).toEqual(unavailable);
    const first = mustOk(await s.settle());
    expect(first?.type).toBe("control_request_completed");
    expect(mustOk(await s.settle("second", { clock: never }))).toStrictEqual(answer);
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
    expect(s.counts()).toEqual(rows(1, 1));
    for (const text of [JSON.stringify([answer, first]), await readFile(s.log, "utf8")]) {
      expect(text).not.toContain(nonce);
      expect(text).not.toContain(s.secret.toString("hex"));
    }
  });
});

describe("physical read budget and active writers", () => {
  it("separates both reads from all new write limits and bounds the prefix before reading", async (t) => {
    const s = await settlementFixture(t);
    const answer = mustOk(await s.settle());
    const log = await s.logBytes();
    const smaller = {
      ...s.options,
      maxSegmentBytes: 1,
      maxAppendBytes: 1,
      maxReadSegmentBytes: log.length,
      writeLimits: { maxLineBytes: 1, maxCommitBytes: 1, maxDepth: 0 },
    };
    for (const extra of [0, 1]) {
      const exact = { ...smaller, maxReadSegmentBytes: log.length + extra };
      expect(
        mustOk(
          await s.settle("first", { clock: never, maxRefusalBytes: 1 }, sqlite, undefined, exact),
        ),
      ).toStrictEqual(answer);
      expect(await lookupStoredCancellation(sqlite, exact, s.query, () => true)).toStrictEqual({
        kind: "found",
        response: answer,
      });
    }
    const low = { ...smaller, maxReadSegmentBytes: log.length - 1 };
    expect(await s.settle("first", {}, sqlite, undefined, low)).toMatchObject({
      error: "append_limit",
    });
    expect(await lookupStoredCancellation(sqlite, low, s.query, () => true)).toStrictEqual(
      unavailable,
    );
    expect(await s.logBytes()).toEqual(log);
  });
  it.for([NaN, Infinity, 0, 1, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid or smaller-than-write budgets %s",
    async (n, t) => {
      const s = await settlementFixture(t);
      const before = await s.logBytes();
      const invalid = { ...s.options, maxReadSegmentBytes: n };
      expect(await s.settle("first", {}, sqlite, undefined, invalid)).toMatchObject({
        error: "invalid_options",
      });
      expect(await lookupStoredCancellation(sqlite, invalid, s.query, () => true)).toEqual(
        unavailable,
      );
      expect(await s.logBytes()).toEqual(before);
    },
  );
  it("does not expand write capacity to the read budget", async (t) => {
    const s = await settlementFixture(t);
    const before = await s.logBytes();
    const small = { ...s.options, maxAppendBytes: 512, maxSegmentBytes: before.length + 1 };
    expect(await s.settle("first", {}, sqlite, undefined, small)).toMatchObject({
      error: "append_limit",
    });
    expect(s.pending()).toBeUndefined();
    expect(await s.logBytes()).toEqual(before);
  });
  it("reports lock contention only to an authorized reader and succeeds on retry", async (t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    const second = mustOk(
      await s.claim("other", s.sign({ id: "ctl_Other", nonce: "additional_nonce_12" })),
    );
    expect(second.kind).toBe("accepted");
    const observations: Awaited<ReturnType<typeof s.lookup>>[] = [];
    const busy: Awaited<ReturnType<typeof s.settle>>[] = [];
    const published = await s.settle("other", {}, sqlite, {
      async write(file, bytes, offset) {
        return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
      },
      async sync(file) {
        observations.push(await s.lookup(false), await s.lookup());
        busy.push(await s.settle("first", { clock: never }));
        await file.sync();
      },
    });
    expect(observations).toEqual([denied, { kind: "busy", retryable: true }]);
    expect(busy).toEqual([{ ok: false, error: "writer_busy" }]);
    expect(mustOk(published)?.outcome).toEqual({ kind: "rejected", code: "terminal_subject" });
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
    expect(mustOk(await s.settle("first", { clock: never }))).toStrictEqual(first);
  });
});

describe("limits on a single settlement", () => {
  it("uses control-only failures only for the new control entry points", async (t) => {
    type Failure<T> = Extract<Awaited<T>, { ok: false }> extends { error: infer E } ? E : never;
    type Extra =
      "control_queue_required" | "log_write_hold_unconfirmed" | "log_flush_hold_unconfirmed";
    expectTypeOf<Extract<Failure<ReturnType<typeof readWorkStore>>, Extra>>().toBeNever();
    expectTypeOf<Extract<Failure<ReturnType<typeof commitWork>>, Extra>>().toBeNever();
    expectTypeOf<
      Extract<Failure<ReturnType<typeof settleCancellation>>, Extra>
    >().toEqualTypeOf<Extra>();
    const s = await workStore(t);
    expect(
      await settleCancellation(
        sqlite,
        { ...s.options, maxReadSegmentBytes: s.options.maxSegmentBytes },
        settings(),
        "first",
      ),
    ).toEqual({
      ok: false,
      error: "control_queue_required",
    });
  });
  it("has no execution path for a missing or malformed submission", async (t) => {
    const s = await settlementFixture(t);
    const bytes = await s.logBytes();
    expect(mustOk(await s.settle("missing", { clock: never }))).toBeNull();
    expect(await s.settle("../file", { clock: never })).toStrictEqual({
      ok: false,
      error: "invalid_submission",
    });
    expect(await s.logBytes()).toEqual(bytes);
  });
  it("finishes an acceptance without reauthenticating a revoked, expired or absent credential", async (t) => {
    const s = await settlementFixture(t);
    s.revoke();
    await unlink(s.path);
    const late = at("2027-01-01T08:30:00.000Z");
    const answer = mustOk(await s.settle("first", { clock: () => late }));
    expect(answer?.outcome).toMatchObject({ kind: "succeeded" });
    expect((await s.history()).events.slice(-2).map((event) => event.occurredAt)).toStrictEqual([
      late,
      late,
    ]);
  });
  it("retains the actual compared revisions if a plan overtakes the request", async (t) => {
    const s = await settlementFixture(t);
    await s.plan();
    const before = await s.logBytes();
    expect(await s.settle("first", { maxRefusalBytes: 1 })).toStrictEqual({
      ok: false,
      error: "refusal_bytes_exceeded",
    });
    expect(await s.logBytes()).toEqual(before);
    const answer = mustOk(await s.settle());
    expect(answer?.outcome).toStrictEqual({
      kind: "rejected",
      code: "revision_mismatch",
      expectedRevision: s.work.created.work.revision,
      observedRevision: s.work.planned.work.revision,
    });
    expect((await s.read()).works).toStrictEqual([s.work.planned]);
    expect((await s.history()).events.slice(-2).map((event) => event.type)).toEqual([
      "work_planning_started",
      "control_request_completed",
    ]);
    expect(mustOk(await s.restart()).kind).toBe("ready");
    expect(mustOk(await s.settle())).toStrictEqual(answer);
  });
  it.for([false, true])(
    "prefers the actual terminal rejection over revision drift (planned %s)",
    async (planned, t) => {
      const s = await settlementFixture(t);
      if (planned) await s.plan();
      const other = mustOk(
        await s.claim("other", s.sign({ id: "ctl_Second", nonce: "different_nonce_123" })),
      );
      expect(other.kind).toBe("accepted");
      const winner = mustOk(await s.settle("other"));
      expect(winner?.outcome).toMatchObject({ kind: "succeeded" });
      const loser = mustOk(await s.settle());
      expect(loser?.outcome).toStrictEqual({ kind: "rejected", code: "terminal_subject" });
      const late = mustOk(
        await s.claim("late", s.sign({ id: "ctl_Late", nonce: "another_nonce_124" })),
      );
      expect(late.kind).toBe("accepted");
      expect(mustOk(await s.settle("late"))?.outcome).toStrictEqual(loser?.outcome);
      expect((await s.history()).events.filter((e) => e.type === "work_canceled")).toHaveLength(1);
      expect(await s.lookup()).toEqual({ kind: "found", response: loser });
    },
  );
  it("treats two independent acceptances with the same ID and target as ambiguous even if only one has completed", async (t) => {
    const s = await settlementFixture(t);
    const first = mustOk(await s.settle());
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: first });
    expect(mustOk(await s.claim("independent", s.sign({ nonce: "another_nonce_126" }))).kind).toBe(
      "accepted",
    );
    expect(await s.lookup()).toStrictEqual(unavailable);
    const other = mustOk(await s.settle("independent"));
    expect(other?.outcome).toEqual({ kind: "rejected", code: "terminal_subject" });
    expect(mustOk(await s.settle())).toStrictEqual(first);
    expect(await s.lookup()).toStrictEqual(unavailable);
  });
  it.for(["throw", "format"])(
    "records only a known commit ID allocation failure (%s)",
    async (point, t) => {
      const s = await settlementFixture(t);
      const valid = makeSeqIds("AfterFailure");
      let first = true;
      const ids: IdGenerator = {
        next(kind) {
          if (!first) return valid.next(kind);
          first = false;
          if (kind !== "commit") throw Error("expected allocation first");
          if (point === "throw") throw Error("private detail");
          return "private detail";
        },
      };
      const result = mustOk(
        await s.settle("first", { deps: { ...s.policy.deps, ids }, maxRefusalBytes: 1 }),
      );
      expect(result?.outcome).toStrictEqual({
        kind: "failed",
        code: "commit_id_allocation_failed",
        stage: "before_work_commit",
      });
      expect((await s.read()).works).toEqual([s.work.created]);
      expect(await readFile(s.log, "utf8")).not.toContain("private detail");
      expect(await s.lookup()).toStrictEqual({ kind: "found", response: result });
      expect(mustOk(await s.settle("first", { clock: never }))).toEqual(result);
    },
  );
  it.for(["throw-event", "malformed-event", "duplicate-event", "duplicate-commit", "clock"])(
    "does not manufacture failure evidence for %s",
    async (point, t) => {
      const s = await settlementFixture(t);
      const before = await s.logBytes();
      const ids: IdGenerator = {
        next(kind) {
          if (kind === "commit")
            return point === "duplicate-commit" ? s.work.result.commitId : "cmt_unique";
          if (point === "duplicate-event") return s.first.eventId;
          if (point === "throw-event") throw Error("extra detail");
          return point === "malformed-event" ? "malformed" : "evt_unique";
        },
      };
      const result = await s.settle("first", {
        deps: { ...s.policy.deps, ids },
        clock: point === "clock" ? never : s.policy.clock,
      });
      expect(result.ok).toBe(false);
      expect(await s.logBytes()).toEqual(before);
      expect({ ...s.counts() }).toStrictEqual(rows(1));
      expect(await s.lookup()).toStrictEqual(unavailable);
    },
  );
  it.for(["line", "depth", "append", "segment"])(
    "respects the current %s limit on effects but can still re-read a confirmation",
    async (point, t) => {
      const s = await settlementFixture(t);
      const before = await s.logBytes();
      const limits = { ...s.options, writeLimits: { ...s.options.writeLimits } };
      if (point === "line") limits.writeLimits.maxLineBytes = 64;
      if (point === "depth") limits.writeLimits.maxDepth = 2;
      if (point === "append") limits.maxAppendBytes = 1;
      if (point === "segment") {
        limits.maxAppendBytes = 1;
        limits.maxSegmentBytes = before.length + 10;
      }
      expect(await s.settle("first", {}, sqlite, undefined, limits)).toMatchObject({ ok: false });
      expect(await s.logBytes()).toEqual(before);
      expect(s.counts()).toEqual(rows(1));
      const first = mustOk(await s.settle());
      expect(
        mustOk(await s.settle("first", { clock: never }, sqlite, undefined, limits)),
      ).toStrictEqual(first);
      expect(await lookupStoredCancellation(sqlite, limits, s.query, () => true)).toStrictEqual({
        kind: "found",
        response: first,
      });
    },
  );
});

describe("project-history read access", () => {
  it("checks permission before reading the query or opening anything", async (t) => {
    const s = await settlementFixture(t);
    mustOk(await s.settle());
    const open = vi.fn(never),
      read = vi.fn(never);
    for (const canReadHistory of [
      () => false,
      never,
      async () => false,
      async () => {
        throw Error("denied");
      },
    ]) {
      const check = vi.fn(canReadHistory);
      expect(
        await lookupStoredCancellation(
          { DatabaseSync: open },
          s.options,
          {
            get op() {
              return read();
            },
            get target() {
              return read();
            },
            get requestId() {
              return read();
            },
          },
          check,
        ),
      ).toStrictEqual(denied);
      expect(check.mock.calls).toEqual([[projectId]]);
    }
    expect(read).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
  it("uses the six fields from confirmed history after collection and nonce pruning", async (t) => {
    const s = await settlementFixture(t);
    const answer = mustOk(await s.settle());
    const log = await s.logBytes();
    // Model the later retention state directly. No response is published by this handler.
    s.change(
      "UPDATE control_submissions SET delivery='collected'; DELETE FROM control_nonce_windows; DELETE FROM control_nonces;",
    );
    s.revoke();
    await unlink(s.path);
    await unlink(s.projection);
    expect(await s.lookup(false)).toStrictEqual(denied);
    expect(await s.lookup()).toStrictEqual({ kind: "found", response: answer });
    expect(Object.keys(answer ?? {}).sort()).toEqual([
      "eventId",
      "outcome",
      "projectId",
      "requestId",
      "type",
      "v",
    ]);
    expect(await s.logBytes()).toEqual(log);
    expect(
      database(
        s.queue,
        (db) => db.prepare("SELECT delivery FROM control_submissions").get()?.["delivery"],
      ),
    ).toBe("collected");
    expect(s.counts()).toEqual({ ...rows(1), nonces: 0, windows: 0 });
  });
  it("has no caller overrides for the project, set or verified cursor", async (t) => {
    const s = await settlementFixture(t);
    const answer = mustOk(await s.settle());
    const query = {
      ...s.query,
      projectId: "prj_Wrong",
      storeSetId: "other",
      prefix: Buffer.alloc(1),
    };
    const check = vi.fn(() => true);
    expect(await lookupStoredCancellation(sqlite, s.options, query, check)).toEqual({
      kind: "found",
      response: answer,
    });
    expect(check.mock.calls).toEqual([[projectId]]);
    expect(
      await lookupStoredCancellation(sqlite, { ...s.options, storeSetId: "other" }, query, check),
    ).toEqual(unavailable);
    expect(
      await lookupStoredCancellation(
        sqlite,
        { ...s.options, setOperation: "incomplete" },
        query,
        check,
      ),
    ).toEqual(unavailable);
  });
});
