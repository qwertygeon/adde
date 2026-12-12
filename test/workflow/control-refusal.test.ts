import { readFile, rename } from "node:fs/promises";
import { Hmac } from "node:crypto";
import { cancellationFields } from "../../src/workflow/storage/cancellation-codec.js";
import { describe, expect, it, vi } from "vitest";
import { claimCancellation } from "../../src/workflow/storage/control-claim.js";
import { prepareCancellationCommit, scanEventLog } from "../../src/workflow/storage/event-log.js";
import { readQueueHistory } from "../../src/workflow/storage/work-history.js";
import { upgradeControlQueue } from "../../src/workflow/storage/work-store-session.js";
import { makeSeqIds, mustOk } from "./domain/helpers/fixtures.js";
import { settleCancellation } from "../../src/workflow/storage/control-settlement.js";
import { settings } from "./helpers/settlement.js";
import { refusalFixture } from "./helpers/control-refusal.js";
import { type ClaimFixture, claimFixture, keyId, nonce, rows } from "./helpers/control-claim.js";
import { database, now, projectId, sqlite, workStore } from "./helpers/control-store.js";
import { migrate } from "./helpers/refusal-migration.js";

describe("pre-execution refusals", () => {
  it("records a failure with no prior acceptance or valid request ID", async (t) => {
    const s = await claimFixture(t);
    const before = await readFile(s.log);
    const input = s.sign({ id: "discard_this_identifier" });
    expect(mustOk(await s.claim("one", input))).toEqual({
      kind: "unclaimed",
      reason: "invalid_request_id",
    });
    expect(await readFile(s.log)).toEqual(before);
    mustOk(await migrate(s));
    const receipt = mustOk(await s.claim("one", input));
    expect(receipt).toStrictEqual({
      kind: "refused",
      reason: "invalid_request_id",
      eventId: expect.any(String),
    });
    if (receipt.kind !== "refused") throw new Error("missing refusal");
    const record = (await readFile(s.log)).subarray(before.length).toString();
    expect(JSON.parse(record)).toStrictEqual({
      schemaVersion: 1,
      type: "control_request_refused",
      id: receipt.eventId,
      correlationId: receipt.eventId,
      actorSource: "unknown",
      projectId,
      occurredAt: now,
      commit: { id: expect.any(String), index: 1, count: 1 },
      payload: { keyId, reason: "invalid_request_id" },
    });
    for (const secret of [
      nonce,
      s.target,
      "discard_this_identifier",
      s.secret.toString("hex"),
      "auth",
      "mac",
    ])
      expect(record).not.toContain(secret);
    expect({ ...s.counts() }).toStrictEqual(rows());
    expect(
      database(
        s.queue,
        (db) => db.prepare("SELECT control_sha256 AS digest FROM queue_meta").get()?.["digest"],
      ),
    ).toMatch(/^[0-9a-f]{64}$/);
    mustOk(await s.restart());
    expect(mustOk(await s.find("one"))).toStrictEqual(receipt);
    expect(await s.claim("one")).toEqual({ ok: false, error: "invalid_submission" });
    expect(mustOk(await s.claim("two"))).toMatchObject({ kind: "accepted" });
    expect({ ...s.counts() }).toStrictEqual(rows(1));
  });
  it("holds an unavailable key outside the queue and checks the same submission after recovery", async (t) => {
    const s = await claimFixture(t);
    mustOk(await migrate(s));
    const before = await readFile(s.log);
    const hold = { ok: true, value: { kind: "unclaimed", reason: "unavailable" } };
    s.change("UPDATE control_keys SET secret_ref=secret_ref||'.other'");
    expect(await s.claim()).toStrictEqual(hold);
    s.change("UPDATE control_keys SET secret_ref=substr(secret_ref,1,length(secret_ref)-6)");
    await rename(s.path, s.path + ".hold");
    expect(await s.claim()).toStrictEqual(hold);
    expect(await readFile(s.log)).toEqual(before);
    expect(mustOk(await s.find())).toBeNull();
    await rename(s.path + ".hold", s.path);
    expect(mustOk(await s.claim())).toMatchObject({ kind: "accepted" });
  });
});

const requestId = "ctl_Check";
const both = { requestId, keyId };
type Example = readonly [string, (s: ClaimFixture) => Uint8Array, object];
function changeAuth(s: ClaimFixture, value: object | undefined) {
  const data = JSON.parse(s.body.toString()) as Record<string, unknown>;
  return Buffer.from(JSON.stringify({ ...data, auth: value }));
}
const cases: Example[] = [
  ["invalid_input", () => Buffer.alloc(0), {}],
  ["invalid_input", () => Buffer.from([0xfe, 0xff]), {}],
  ["invalid_input", (s) => s.sign({ extra: "privateField" }), both],
  ["invalid_input", () => Buffer.from("[".repeat(7200) + "]".repeat(7200)), {}],
  [
    "invalid_input",
    (s) =>
      Buffer.from(
        s.body
          .toString()
          .replace('{"v":1', '{"v":1,"extra":' + "[".repeat(7200) + "]".repeat(7200)),
      ),
    both,
  ],
  [
    "invalid_input",
    (s) =>
      Buffer.from(
        s.body
          .toString()
          .replace('{"v":1', '{"v":1,"extra":' + '{"inner":'.repeat(1400) + "0" + "}".repeat(1400)),
      ),
    both,
  ],
  ["invalid_input", (s) => s.sign({ extra: '\\"' + "[{".repeat(150) }), both],
  [
    "unsupported_version",
    (s) => Buffer.from(s.body.toString().replace('"v":1', '"\\u0076" : 1e0')),
    both,
  ],
  ["too_large", () => Buffer.alloc(65537), {}],
  ["too_large", () => Buffer.alloc(16385), {}],
  [
    "duplicate_json_key",
    (s) => Buffer.from(s.body.toString().replace('"id":', '"id":"ctl_Prev","id":')),
    { keyId },
  ],
  [
    "duplicate_json_key",
    (s) => Buffer.from(s.body.toString().replace('"auth":', '"auth":{},"auth":')),
    { requestId },
  ],
  [
    "duplicate_json_key",
    (s) => Buffer.from(s.body.toString().replace('"keyId":', '"keyId":"other","keyId":')),
    { requestId },
  ],
  [
    "duplicate_json_key",
    (s) =>
      Buffer.from(s.body.toString().replace('"auth":', '"other":{"keyId":0,"keyId":1},"auth":')),
    both,
  ],
  [
    "duplicate_json_key",
    (s) =>
      Buffer.from(s.body.toString().replace('"auth":{', '"auth":{"nested":{"keyId":0,"keyId":1},')),
    both,
  ],
  ["invalid_request_id", (s) => s.sign({ id: "?" }), { keyId }],
  ["invalid_project", (s) => s.sign({ projectId: "prj_Elsewhere" }), both],
  ["unsupported_version", (s) => s.sign({ v: 2 }), both],
  ["unregistered_operation", (s) => s.sign({ op: "approve" }), both],
  ["invalid_target", (s) => s.sign({ target: "not-work" }), both],
  ["invalid_nonce", (s) => s.sign({ nonce: "short" }), both],
  ["invalid_time", (s) => s.sign({ requestedAt: "yesterday" }), both],
  ["missing_auth", (s) => changeAuth(s, undefined), { requestId }],
  ["invalid_auth", (s) => changeAuth(s, { keyId: "?", mac: "no" }), { requestId }],
  ["invalid_auth", (s) => changeAuth(s, { keyId, mac: "no" }), both],
  [
    "unknown_key",
    (s) => changeAuth(s, { keyId: "Unregistered", mac: "0".repeat(64) }),
    { requestId, keyId: "Unregistered" },
  ],
  [
    "revoked_key",
    (s) => {
      s.revoke();
      return s.body;
    },
    both,
  ],
  ["bad_mac", (s) => changeAuth(s, { keyId, mac: "0".repeat(64) }), both],
  ["clock_skew", (s) => s.sign({ requestedAt: "2026-12-11T23:59:29.999Z" }), both],
];
describe("general verification and submission-specific results", () => {
  it.for(cases)(
    "audits only the identifiers available at %s %#",
    async ([reason, make, identity], t) => {
      const s = await refusalFixture(t);
      const before = await readFile(s.log);
      const prev = await s.read();
      const received = mustOk(await s.claim("case", make(s)));
      const rid = "requestId" in identity ? { requestId } : {};
      expect(received).toStrictEqual({
        kind: "refused",
        ...rid,
        reason,
        eventId: expect.any(String),
      });
      if (received.kind !== "refused") throw Error("missing refusal");
      const suffix = (await readFile(s.log)).subarray(before.length).toString();
      expect(suffix.match(/\n/g)).toHaveLength(1);
      expect(JSON.parse(suffix)).toStrictEqual({
        schemaVersion: 1,
        id: received.eventId,
        type: "control_request_refused",
        projectId,
        occurredAt: now,
        actorSource: "unknown",
        correlationId: received.eventId,
        commit: { id: expect.any(String), index: 1, count: 1 },
        payload: { reason, ...identity },
      });
      expect(s.counts()).toEqual(rows());
      const after = mustOk(await s.restart());
      expect(after.works).toEqual(prev.works);
      expect(mustOk(await s.find("case"))).toStrictEqual(received);
      const answer = mustOk(await settleCancellation(sqlite, s.options, settings(), "case"));
      expect(answer).toStrictEqual({
        v: 1,
        projectId,
        ...rid,
        type: "control_request_refused",
        eventId: received.eventId,
        outcome: { code: reason },
      });
      expect((await readFile(s.log)).length).toBe(before.length + Buffer.byteLength(suffix));
    },
  );
  it("reserves a submission only for an authoritative decision", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    const wait = (reason: string) => ({ ok: true, value: { kind: "unclaimed", reason } });
    for (const op of ["project.purge", "workflow.init", "workflow.enable"]) {
      expect(await s.claim("one", s.sign({ op, target: undefined }))).toEqual(
        wait("unsupported_operation"),
      );
    }
    expect(await s.claim("one", s.sign({ target: "wrk_Missing" }))).toEqual(
      wait("unsupported_target"),
    );
    expect(await s.claim("one", new Uint8Array(new SharedArrayBuffer(2)))).toEqual(
      wait("invalid_input"),
    );
    expect(await s.claim("one", Buffer.from(""), { skewMs: -1 })).toEqual(wait("invalid_context"));
    expect(await s.claim("one", Buffer.alloc(65537), { maxRequestBytes: 65537 })).toEqual(
      wait("invalid_context"),
    );
    expect(await s.claim("?", Buffer.from(""))).toEqual({ ok: false, error: "invalid_submission" });
    expect(await readFile(s.log)).toEqual(before);
    expect(mustOk(await s.find("one"))).toBeNull();
    expect(
      mustOk(await s.claim("one", s.body, { maxRequestBytes: s.body.length - 1 })),
    ).toMatchObject({ kind: "refused", reason: "too_large" });
    expect(mustOk(await s.claim("two", s.body, { maxRequestBytes: s.body.length }))).toMatchObject({
      kind: "accepted",
    });
  });
  it("applies the refusal cap including the newline and never consumes a rejected write", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    const input = Buffer.from("!");
    mustOk(await s.claim("sized", input));
    const after = await readFile(s.log);
    const n = after.length - before.length;
    expect(await s.claim("next", input, { maxRefusalBytes: n - 1 })).toEqual({
      ok: false,
      error: "refusal_bytes_exceeded",
    });
    expect(mustOk(await s.find("next"))).toBeNull();
    expect(await readFile(s.log)).toEqual(after);
    expect(mustOk(await s.claim("next", input, { maxRefusalBytes: n }))).toMatchObject({
      kind: "refused",
      reason: "invalid_input",
    });
    expect((await readFile(s.log)).length).toBe(after.length + n);
  });
  it("keeps urgent holds out of the refusal log", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    s.change("UPDATE queue_meta SET disabled_at='" + now + "',disabled_reason='requested'");
    for (const input of [Buffer.alloc(65537), Buffer.from("!"), s.body]) {
      const outcome = await s.claim("pause", input);
      expect(outcome).toMatchObject({ ok: false, error: expect.any(String) });
      expect(JSON.stringify(outcome)).not.toContain(s.root);
    }
    s.change("UPDATE queue_meta SET disabled_at=NULL,disabled_reason=NULL");
    expect(await readFile(s.log)).toEqual(before);
    expect(mustOk(await s.find("pause"))).toBeNull();
    expect(mustOk(await s.claim("pause"))).toMatchObject({ kind: "accepted" });
  });
});

describe("refusal event boundary", () => {
  it("preserves the standalone codec and its error priority", async (t) => {
    const s = await refusalFixture(t);
    const base = (await readFile(s.log)).length;
    const body = changeAuth(s, { keyId, mac: "0".repeat(64) });
    mustOk(await s.claim("one", body));
    const log = (await readFile(s.log)).subarray(base);
    const event = JSON.parse(log.toString()) as Record<string, unknown>;
    const { payload, type, ...common } = event;
    if (type !== "control_request_refused") throw Error("refusal expected");
    const fields = common as Parameters<typeof cancellationFields>[1];
    const invalid = { ok: false, error: "invalid_payload" };
    expect(cancellationFields(type, fields, undefined, payload)).toEqual(invalid);
    const mixed = { ...fields, correlationId: "other" };
    for (const format of [undefined, 3, 4] as const) {
      for (const malformed of [
        { ...both, reason: "nonce_reused", unexpected: true },
        { reason: "nonce_reused" },
        {},
        null,
      ]) {
        expect(cancellationFields(type, mixed, undefined, malformed, undefined, format)).toEqual(
          invalid,
        );
      }
      expect(
        cancellationFields(
          type,
          mixed,
          undefined,
          { ...both, reason: "nonce_reused" },
          undefined,
          format,
        ),
      ).toEqual({ ok: false, error: "invalid_envelope" });
    }
    expect(
      cancellationFields(type, { ...fields, correlationId: "other" }, undefined, {
        reason: "bad_mac",
      }),
    ).toEqual(invalid);
    expect(cancellationFields(type, fields, undefined, payload, undefined, 4)).toMatchObject({
      ok: true,
    });
  });
  it.for(["JSON", "UTF-8", "RangeError", "token SyntaxError"])(
    "retries a valid submission after an internal %s error",
    async (stage, t) => {
      const s = await refusalFixture(t);
      const before = await readFile(s.log);
      const counts = s.counts();
      const text = s.body.toString();
      let failures = 0;
      const fail = (): never => {
        failures++;
        if (stage === "RangeError") throw new RangeError("internal");
        if (stage === "token SyntaxError") throw new SyntaxError("internal");
        throw new Error("private-example-error");
      };
      const parse = JSON.parse;
      const decode = TextDecoder.prototype.decode;
      const spy =
        stage !== "UTF-8"
          ? vi
              .spyOn(JSON, "parse")
              .mockImplementation((source, reviver) =>
                source === (stage === "token SyntaxError" ? '"nonce"' : text)
                  ? fail()
                  : (parse(source, reviver) as unknown),
              )
          : vi.spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
              this: InstanceType<typeof TextDecoder>,
              ...args
            ) {
              const source = decode.apply(this, args);
              return source === text ? fail() : source;
            });
      try {
        expect(await s.claim()).toStrictEqual({
          ok: true,
          value: { kind: "unclaimed", reason: "unavailable" },
        });
        expect(failures).toBe(1);
      } finally {
        spy.mockRestore();
      }
      expect(await readFile(s.log)).toEqual(before);
      expect(s.counts()).toEqual(counts);
      expect(mustOk(await s.find())).toBeNull();
      expect(mustOk(await s.claim())).toMatchObject({ kind: "accepted" });
    },
  );
  it("keeps a local verification calculation failure separate from a negative verdict", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    const spy = vi.spyOn(Hmac.prototype, "digest").mockImplementationOnce(() => {
      throw new Error("private-example-error");
    });
    try {
      expect(await s.claim()).toStrictEqual({
        ok: true,
        value: { kind: "unclaimed", reason: "unavailable" },
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(s.log)).toEqual(before);
    expect(mustOk(await s.find())).toBeNull();
    expect(mustOk(await s.claim())).toMatchObject({ kind: "accepted" });
  });
  it("uses the actual view and leaves detached and shared transports unclaimed", async (t) => {
    const s = await refusalFixture(t);
    const altered = new Uint8Array(s.body);
    const fake = new Uint8Array(new SharedArrayBuffer(altered.length));
    fake.set(altered);
    Object.defineProperty(fake, "buffer", { value: new ArrayBuffer(1) });
    expect(mustOk(await s.claim("same", fake))).toEqual({
      kind: "unclaimed",
      reason: "invalid_input",
    });
    const detached = new Uint8Array(20);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(mustOk(await s.claim("same", detached))).toEqual({
      kind: "unclaimed",
      reason: "invalid_input",
    });
    expect(mustOk(await s.find("same"))).toBeNull();
    let hits = 0;
    for (const name of [
      "buffer",
      "byteLength",
      "byteOffset",
      "length",
      "valueOf",
      Symbol.iterator,
    ]) {
      Object.defineProperty(altered, name, {
        get() {
          hits++;
          return 65537;
        },
      });
    }
    const result = s.claim("same", altered);
    altered.fill(0);
    expect(mustOk(await result)).toMatchObject({ kind: "accepted" });
    expect(hits).toBe(0);
    const large = new Uint8Array(65537);
    Object.defineProperty(large, "byteLength", { value: 1 });
    expect(mustOk(await s.claim("large", large))).toMatchObject({
      kind: "refused",
      reason: "too_large",
    });
  });

  it("keeps syntax, size and otherwise valid submissions pending across a completed restore", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    s.change(
      "UPDATE control_keys SET restore_key_id=key_id;UPDATE queue_meta SET latest_restore_key_id=(SELECT key_id FROM control_keys)",
    );
    for (const input of [Buffer.from("!"), Buffer.alloc(65537), s.body]) {
      expect(await s.claim("same", input)).toMatchObject({ ok: false, error: "startup_required" });
    }
    expect(await readFile(s.log)).toEqual(before);
    expect(
      database(
        s.queue,
        (db) => db.prepare("SELECT count(*) AS n FROM control_submissions").get()?.["n"],
      ),
    ).toBe(0);
    expect(s.counts()).toEqual(rows());
  });

  it("accounts for malformed input before a project has any Work or control key", async (t) => {
    const s = await workStore(t);
    mustOk(await upgradeControlQueue(sqlite, s.options));
    mustOk(await migrate(s));
    const before = await s.read();
    const receipt = mustOk(
      await claimCancellation(
        sqlite,
        s.options,
        { clock: () => now, ids: makeSeqIds("Before"), maxRefusalBytes: 4096 },
        "declined",
        Buffer.alloc(0),
      ),
    );
    expect(receipt).toStrictEqual({
      kind: "refused",
      reason: "invalid_input",
      eventId: expect.any(String),
    });
    expect((await s.read()).works).toEqual(before.works);
    expect(
      database(s.queue, (db) => db.prepare("SELECT count(*) AS n FROM control_keys").get()?.["n"]),
    ).toBe(0);
  });
  it("rejects impossible identities, unregistered reasons and extra payload fields during encoding and decoding", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    mustOk(await s.claim("no", Buffer.alloc(0)));
    const event = JSON.parse((await readFile(s.log)).subarray(before.length).toString()) as Record<
      string,
      unknown
    >;
    const base = { ...s.options, queueFormat: 4 as const };
    const limits = { ...s.options.writeLimits, maxRefusalBytes: 4096 };
    const rejected = [
      {},
      { reason: "toString" },
      { reason: "unavailable", ...both },
      { reason: "invalid_context" },
      { reason: "predates_restore", ...both },
      { reason: "nonce_reused", requestId },
      { reason: "nonce_reused", keyId },
      { reason: "unknown_key", keyId },
      { reason: "revoked_key", requestId },
      { reason: "bad_mac", keyId },
      { reason: "clock_skew", requestId },
      { reason: "invalid_request_id", ...both },
      { reason: "too_large", requestId },
      { reason: "duplicate_json_key", requestId: "ctl_bad?" },
      { reason: "duplicate_json_key", keyId: "?" },
      { reason: "missing_auth", ...both },
      { reason: "invalid_auth", keyId },
      { reason: "invalid_input", keyId: null },
      { reason: "bad_mac", ...both, mac: "unwanted" },
      { reason: "invalid_input", nonce },
      { reason: "invalid_input", target: s.target },
    ].map((payload) => ({ ...event, payload }));
    for (const patch of [
      ...rejected,
      { ...event, workId: s.target },
      { ...event, correlationId: "evt_other" },
      { ...event, causationId: "evt_other" },
      { ...event, actorSource: "human_local" },
    ]) {
      expect(prepareCancellationCommit(patch, projectId, limits, 4).ok, JSON.stringify(patch)).toBe(
        false,
      );
      const log = Buffer.concat([before, Buffer.from(JSON.stringify(patch) + "\n")]);
      expect(() => readQueueHistory(log, base)).toThrow();
    }
    const log = await readFile(s.log);
    expect(prepareCancellationCommit(event, projectId, limits).ok).toBe(false);
    expect(prepareCancellationCommit(event, projectId, limits, 3).ok).toBe(false);
    expect(prepareCancellationCommit(event, projectId, limits, 4).ok).toBe(true);
    expect(scanEventLog(log, projectId, "with_cancellations").issue).toMatchObject({
      code: "invalid_payload",
    });
    expect(scanEventLog(log, projectId, "with_refusals").issue).toBeNull();
    expect(readQueueHistory(await readFile(s.log), base).cancellations.refused.size).toBe(1);
  });
});
