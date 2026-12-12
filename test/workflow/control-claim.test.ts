import { chmod, readFile, unlink } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { verifyStoredControlRequest } from "../../src/workflow/storage/control-reader.js";
import {
  claimCancellation,
  findControlSubmission,
} from "../../src/workflow/storage/control-claim.js";
import {
  commitWork,
  findWorkSubmission,
  linkWorkSubmission,
  readWorkStore,
} from "../../src/workflow/storage/work-store.js";
import { upgradeControlQueue } from "../../src/workflow/storage/work-store-session.js";
import { at, makeSeqIds, mustOk } from "./domain/helpers/fixtures.js";
import { claimFixture, keyId, nonce, rows } from "./helpers/control-claim.js";
import { database, now, original, sqlite, workStore } from "./helpers/control-store.js";

const failed = { ok: false };
const accepted = { kind: "accepted", requestId: "ctl_Check" };
const replay = { kind: "refused", reason: "nonce_reused", requestId: "ctl_Check" };
const unclaimed = (reason: string) => ({ ok: true, value: { kind: "unclaimed", reason } });
const shift = (ms: number) => at(new Date(Date.parse(now) + ms).toISOString());

describe("authenticated cancellation submission", () => {
  it("recovers the original and gives an identical external resubmission only its own refusal", async (context) => {
    const s = await claimFixture(context);
    const before = await s.read();
    const receipt = mustOk(await s.claim());
    expect(receipt).toMatchObject(accepted);
    if (receipt.kind !== "accepted") throw new Error("missing acceptance");
    expect(s.counts()).toEqual(rows(1));
    expect((await s.read()).works).toEqual(before.works);
    expect(mustOk(await s.find())).toStrictEqual(receipt);
    expect(await s.claim()).toStrictEqual({ ok: false, error: "invalid_submission" });
    expect(mustOk(await s.find("absent"))).toBeNull();
    expect(mustOk(await s.restart()).kind).toBe("ready");
    const refusal = mustOk(await s.claim("second"));
    if (refusal.kind !== "refused") throw new Error("missing refusal");
    expect(refusal).toStrictEqual({ ...replay, eventId: expect.any(String) });
    expect(refusal.eventId).not.toEqual(receipt.eventId);
    expect(mustOk(await s.find("second"))).toStrictEqual(refusal);
    expect(mustOk(await s.find())).toStrictEqual(receipt);
    expect(s.counts()).toEqual(rows(1, 1));
    const log = await readFile(s.log, "utf8");
    expect(log.match(/control_request_accepted/g)).toHaveLength(1);
    expect(log.match(/control_request_refused/g)).toHaveLength(1);
    const last = log.trimEnd().split("\n").at(-1);
    expect(last).not.toContain(receipt.eventId);
    expect(last).not.toContain(s.target);
    expect(log).not.toContain("work_canceled");
    expect(log).not.toContain("control_request_completed");
    const mac = macOf(s.body);
    for (const value of [
      log,
      JSON.stringify(receipt),
      JSON.stringify(refusal),
      JSON.stringify(
        database(s.projection, (db) =>
          db.prepare("SELECT detail_json FROM event_observations").all(),
        ),
      ),
    ]) {
      for (const secret of [s.secret.toString("hex"), s.path, mac, nonce])
        expect(value).not.toContain(secret);
    }
    expect((await s.read()).works).toStrictEqual(before.works);
    expect(await commitWork(sqlite, s.options, s.work.plan(before))).toMatchObject({
      error: "stale_work_base",
    });
    mustOk(await commitWork(sqlite, s.options, s.work.plan(await s.read())));
    expect(
      mustOk(await linkWorkSubmission(sqlite, s.options, { ...original, submissionId: "s2" }))
        ?.kind,
    ).toBe("linked");
    expect(mustOk(await findWorkSubmission(sqlite, s.options, original))?.kind).toBe("exact");
    expect(mustOk(await upgradeControlQueue(sqlite, s.options)).kind).toBe("current");
    expect(mustOk(await s.restart()).works).toEqual([s.work.planned]);
    expect(mustOk(await s.find())).toEqual(receipt);
    expect(mustOk(await s.find("second"))).toStrictEqual(refusal);
  });

  it("keeps a format 2 store inactive and consumes no version", async (context) => {
    const s = await workStore(context);
    const settings = { clock: () => now, ids: makeSeqIds("Test"), maxRefusalBytes: 4096 };
    expect(
      await claimCancellation(sqlite, s.options, settings, "file", Buffer.from("{}")),
    ).toMatchObject({ error: "control_queue_required" });
    expect(await findControlSubmission(sqlite, s.options, "file")).toMatchObject({
      error: "control_queue_required",
    });
    expect(database(s.queue, (db) => db.prepare("PRAGMA user_version").get())).toEqual({
      user_version: 2,
    });
  });

  it("holds a verified key only when the valid migration record is still planned", async (context) => {
    const s = await claimFixture(context);
    const verify = () =>
      verifyStoredControlRequest(sqlite, s.body, {
        ...s.options,
        expectedRestore: null,
        mode: "ordinary",
        now,
      });
    expect(await verify()).toMatchObject({ kind: "claim_candidate" });
    s.change("UPDATE schema_migrations SET status='planned' WHERE from_version=2");
    expect(await verify()).toMatchObject({ kind: "held", reason: "store_set_diverged" });
    expect(await s.claim()).toMatchObject(failed);
    expect(s.counts()).toEqual(rows());
    s.change("UPDATE schema_migrations SET status='applied' WHERE from_version=2");
    expect(await verify()).toMatchObject({ kind: "claim_candidate" });
    expect(mustOk(await s.claim())).toMatchObject(accepted);
  });

  it("scopes one-time values to a key, not the request ID", async (context) => {
    const s = await claimFixture(context);
    const first = mustOk(await s.claim());
    const changed = mustOk(await s.claim("changed", s.sign({ id: "ctl_Different" })));
    expect(changed).toMatchObject({ ...replay, requestId: "ctl_Different" });
    const other = await s.addKey("Key2");
    expect(mustOk(await s.claim("second", other.sign()))).toMatchObject(accepted);
    expect(mustOk(await s.claim("third", s.sign({ nonce: "separate_nonce_02" })))).toMatchObject(
      accepted,
    );
    expect(mustOk(await s.find())).toEqual(first);
    expect(s.counts()).toEqual(rows(3, 1));
  });

  it("leaves an unknown Work pending even if the authenticated nonce was used", async (context) => {
    const s = await claimFixture(context);
    const first = mustOk(await s.claim());
    const log = await readFile(s.log);
    const changed = s.sign({ id: "ctl_Different", target: "wrk_Other" });
    expect(await s.claim("other", changed)).toEqual(unclaimed("unsupported_target"));
    expect(mustOk(await s.find("other"))).toBeNull();
    expect(await readFile(s.log)).toEqual(log);
    expect(s.counts()).toEqual(rows(1));
    expect(mustOk(await s.find())).toStrictEqual(first);
  });

  it("never uses a failed verification or a different operation to write a replay", async (context) => {
    const s = await claimFixture(context);
    const first = mustOk(await s.claim());
    const prior = await readFile(s.log);
    for (const op of [
      { op: "task.cancel", target: "tsk_A" },
      { op: "workflow.enable", target: undefined },
    ]) {
      expect(await s.claim("copy", s.sign(op))).toEqual(unclaimed("unsupported_operation"));
    }
    expect(
      await s.claim("copy", Buffer.from(s.body.toString().replace("ctl_Check", "ctl_Other"))),
    ).toEqual(unclaimed("bad_mac"));
    expect(await s.claim("copy", s.body, { clock: () => shift(30001) })).toEqual(
      unclaimed("clock_skew"),
    );
    await chmod(s.path, 0o644);
    expect(await s.claim("copy")).toEqual(unclaimed("unavailable"));
    await unlink(s.path);
    expect(await s.claim("copy")).toEqual(unclaimed("unavailable"));
    s.revoke();
    expect(await s.claim("copy")).toEqual(unclaimed("revoked_key"));
    expect(mustOk(await s.find())).toEqual(first);
    expect(s.counts()).toEqual(rows(1));
    expect(await readFile(s.log)).toEqual(prior);
  });

  it("copies the bounded request before the first asynchronous step", async (context) => {
    const s = await claimFixture(context);
    const result = s.claim();
    s.body.fill(0);
    expect(mustOk(await result)).toMatchObject(accepted);
    expect(mustOk(await s.find())).toMatchObject(accepted);
  });

  it.for([
    [-30000, 30000, 270000],
    [30000, 30000, 330000],
    [-300000, 300000, 300000],
    [300000, 300000, 600000],
    [0, 0, 300000],
  ] as const)(
    "retains a consumed nonce through the later endpoint %#",
    async ([diff, skewMs, expected], context) => {
      const s = await claimFixture(context);
      const result = mustOk(
        await s.claim("first", s.sign({ requestedAt: shift(diff) }), { skewMs }),
      );
      expect(result).toMatchObject(accepted);
      expect(
        database(s.queue, (db) =>
          db.prepare("SELECT retain_through_ms FROM control_nonce_windows").get(),
        ),
      ).toEqual({ retain_through_ms: Date.parse(now) + expected });
      expect(
        database(s.queue, (db) =>
          db.prepare("SELECT key_id,nonce,consumed_at,request_id FROM control_nonces").get(),
        ),
      ).toEqual({ key_id: keyId, nonce, consumed_at: now, request_id: "ctl_Check" });
    },
  );

  it("keeps unsupported or unauthenticated inputs unclaimed and does not spend a nonce", async (context) => {
    const s = await claimFixture(context);
    const prior = await readFile(s.log);
    for (const [data, reason] of [
      [s.sign({ projectId: "prj_Other" }), "invalid_project"],
      [s.sign({ op: "unknown" }), "unregistered_operation"],
      [s.sign({ v: 2 }), "unsupported_version"],
      [s.sign({ id: "other" }), "invalid_request_id"],
      [s.sign({ target: "wrk_Missing" }), "unsupported_target"],
      [s.sign({ target: "tsk_B" }), "invalid_target"],
      [s.sign({ requestedAt: shift(-30001) }), "clock_skew"],
      [s.sign({ requestedAt: shift(30001) }), "clock_skew"],
      [s.sign({ nonce: "short" }), "invalid_nonce"],
      [s.sign({ op: "task.cancel", target: "tsk_T" }), "unsupported_operation"],
      [Buffer.from(s.body.toString().replace(keyId, "Another")), "unknown_key"],
      [Buffer.from(s.body.toString().replace(s.target, "wrk_Custom")), "bad_mac"],
      [Buffer.from(s.body.toString().replace('{"v":1', '{"v":1,"v":1')), "duplicate_json_key"],
      [Buffer.alloc(65537), "too_large"],
      [new Uint8Array(new SharedArrayBuffer(15)), "invalid_input"],
    ] as const) {
      expect(await s.claim("first", data)).toEqual(unclaimed(reason));
    }
    expect(await s.claim("first", s.body, { maxRequestBytes: s.body.length - 1 })).toEqual(
      unclaimed("too_large"),
    );
    expect(await s.claim("first", s.body, { skewMs: 300001 })).toEqual(
      unclaimed("invalid_context"),
    );
    expect(s.counts()).toEqual(rows());
    expect(await readFile(s.log)).toEqual(prior);
    expect(await readWorkStore(sqlite, s.options)).toMatchObject({ ok: true });
    expect(mustOk(await s.claim())).toMatchObject(accepted);
  });

  it.for(["", "/target", "../name", "_leading", "x".repeat(65), "a\0b", "unit\n"])(
    "rejects invalid submission identity %#",
    async (id, context) => {
      const s = await claimFixture(context);
      expect(await s.claim(id)).toMatchObject({ error: "invalid_submission" });
      expect(await s.find(id)).toMatchObject({ error: "invalid_submission" });
      expect(s.counts()).toEqual(rows());
    },
  );
});

function macOf(body: Buffer) {
  const value: unknown = JSON.parse(body.toString());
  if (
    !value ||
    typeof value !== "object" ||
    !("auth" in value) ||
    !value.auth ||
    typeof value.auth !== "object" ||
    !("mac" in value.auth) ||
    typeof value.auth.mac !== "string"
  )
    throw new Error("invalid test request");
  return value.auth.mac;
}
