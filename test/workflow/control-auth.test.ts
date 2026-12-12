import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { parseProjectId, parseUtcInstant } from "../../src/workflow/domain/index.js";
import { mustOk } from "./domain/helpers/fixtures.js";
import {
  CONTROL_REQUEST_BYTES,
  MAX_CONTROL_REQUEST_BYTES,
} from "../../src/workflow/control/envelope.js";
import {
  CONTROL_SKEW_MS,
  MAX_CONTROL_SKEW_MS,
  verifyControlRequest,
  type ControlReader,
  type Verification,
  type StoredCapability,
  type RestoreBoundary,
} from "../../src/workflow/control/verify.js";

const projectId = mustOk(parseProjectId("prj_Test"));
const other = mustOk(parseProjectId("prj_Another"));
const time = (raw: string) => mustOk(parseUtcInstant(raw));
const now = time("2026-01-02T03:04:05.1Z");
const at = (ms: number) => time(new Date(Date.parse(now) + ms).toISOString());
const keyId = "key_test";
const secret = Uint8Array.from({ length: 32 }, (_, i) => i);
const active = {
  status: "active",
  projectId,
  keyId,
  algorithm: "HMAC-SHA-256",
  keyVersion: 1,
  restoreKeyId: null,
  secret,
} as const;
const afterRestore = { ...active, restoreKeyId: keyId };
const standard: Verification = { projectId, now, mode: "ordinary", restore: null };
const hold: Verification = { ...standard, mode: "held" };
const restored: RestoreBoundary = {
  projectId,
  detectedAt: now,
  freshKeyId: keyId,
  phase: "recovering",
};
const base = {
  v: 1,
  id: "ctl_Test1",
  op: "work.cancel",
  projectId,
  requestedAt: "2026-01-02T03:04:05.1Z",
  nonce: "1234567890abcdef1234567890abcdef",
  target: "wrk_A",
};
const write = (value: unknown) => Buffer.from(JSON.stringify(value));
function signed(changes: Record<string, unknown> = {}, useKey = keyId, key = secret) {
  const fields = { ...base, ...changes };
  const mac = createHmac("sha256", key)
    .update(JSON.stringify(fields, Object.keys(fields).sort()))
    .digest("hex");
  return { ...fields, auth: { keyId: useKey, mac } };
}
function source(row: StoredCapability = active) {
  return {
    capability: vi.fn<ControlReader["capability"]>(() => row),
    nonceUsed: vi.fn<ControlReader["nonceUsed"]>(() => false),
    earlierKeysRevoked: vi.fn<ControlReader["earlierKeysRevoked"]>(() => true),
  };
}
function check(
  bytes: Uint8Array,
  options: Verification = standard,
  reader: ControlReader = source(),
) {
  return verifyControlRequest(bytes, options, reader);
}
const resume = { op: "workflow.enable", target: undefined };
const resumeBytes = write(signed(resume));
const request = write(signed());

describe("signed control request candidates", () => {
  // Independent vectors from Python's hmac.digest with bytes(range(32)) and sorted compact JSON.
  it.each([
    ["work.cancel", "wrk_A", "ad679522cb1b668a72d46f94a0f690c45c480d27e285fc9f15d99fa16ab16ad4"],
    ["key.issue", "개발 도구", "9f6a767188b86b6ff10cd96e47365bd8a6de2da7004b24a05ea6f4f06a2a0538"],
    [
      "workflow.enable",
      undefined,
      "f085e2e0ac1a4c459e86b79c73c0e8cc2c345fd5328a240b632c963c40e9b553",
    ],
  ] as const)("verifies %s independently of insertion order and whitespace", (op, target, mac) => {
    const reader = source();
    const input = Buffer.from(
      JSON.stringify({ auth: { mac, keyId }, ...base, op, target }, null, 2),
    );
    const checked = check(input, standard, reader);
    expect(checked.kind).toBe("claim_candidate");
    if (checked.kind !== "claim_candidate") throw new Error("Missing candidate");
    expect(checked.request).toEqual({
      ...base,
      op,
      target,
      requestedAt: now,
      keyId,
      retainNonceThroughMs: Date.parse(now) + MAX_CONTROL_SKEW_MS,
    });
    expect(Object.hasOwn(checked.request, "target")).toBe(target !== undefined);
    expect(Object.isFrozen(checked.request)).toBe(true);
    expect(Object.isFrozen(checked)).toBe(true);
    expect(reader.capability).toHaveBeenCalledExactlyOnceWith(projectId, keyId);
    expect(reader.nonceUsed).toHaveBeenCalledExactlyOnceWith(projectId, keyId, base.nonce);
    expect(JSON.stringify(checked)).not.toContain(mac);
  });
  it.each([
    ["workflow.init", undefined],
    ["workflow.disable", undefined],
    ["workflow.enable", undefined],
    ["workflow.rebuild", undefined],
    ["work.cancel", "wrk_1"],
    ["task.cancel", "tsk_1"],
    ["definition.pause", "wdf_1"],
    ["definition.stop", "wdf_1"],
    ["runtime.stop", "runtime-1"],
    ["key.issue", "Mac 도구"],
    ["key.revoke", "key_2"],
    ["project.purge", undefined],
  ] as const)("checks the registered subject for %s", (op, target) => {
    const result = check(write(signed({ op, target })));
    expect(result.kind).toBe(
      op === "project.purge" ? "human_decision_required" : "claim_candidate",
    );
    expect(result).toMatchObject({ request: { op, projectId } });
  });
  it.each([
    { id: "ctl_B" },
    { op: "task.cancel", target: "tsk_A" },
    { target: "wrk_B" },
    { requestedAt: now },
    { requestedAt: at(1) },
    { nonce: base.nonce + "x" },
  ])("rejects altered signed field %#", (change) => {
    const reader = source();
    expect(check(write({ ...signed(), ...change }), standard, reader)).toMatchObject({
      kind: "refused",
      reason: "bad_mac",
    });
    expect(reader.nonceUsed).not.toHaveBeenCalled();
  });
  it("binds all visits to the current project and key", () => {
    const reader = source();
    expect(check(write({ ...signed(), projectId: other }), standard, reader)).toMatchObject({
      reason: "invalid_project",
    });
    expect(reader.capability).not.toHaveBeenCalled();
    expect(
      check(
        write({ ...signed(), projectId: other }),
        { ...standard, projectId: other },
        source({ ...active, projectId: other }),
      ),
    ).toMatchObject({ reason: "bad_mac" });
    expect(check(request, standard, reader).kind).toBe("claim_candidate");
    reader.capability.mockReturnValue({ status: "revoked" });
    expect(check(request, standard, reader)).toEqual({
      kind: "refused",
      reason: "revoked_key",
      requestId: base.id,
      keyId,
    });
    expect(reader.capability).toHaveBeenCalledTimes(2);
    expect(reader.nonceUsed).toHaveBeenCalledTimes(1);
  });
  it("does not read the transport pid or use it to repair missing authentication", () => {
    const observe = vi.fn(() => 1);
    const transport = {
      get pid() {
        return observe();
      },
    };
    const config = { ...standard, requester: transport };
    expect(check(request, config).kind).toBe("claim_candidate");
    expect(check(write(base), config)).toEqual({
      kind: "refused",
      reason: "missing_auth",
      requestId: base.id,
    });
    expect(observe).not.toHaveBeenCalled();
  });
  it("another key cannot reuse this MAC", () => {
    const swap = "key_replacement";
    const row = { ...active, keyId: swap, secret: new Uint8Array(32).fill(11) };
    expect(check(write(signed({}, swap)), standard, source(row))).toMatchObject({
      reason: "bad_mac",
    });
    expect(check(write(signed({}, swap, row.secret)), standard, source(row)).kind).toBe(
      "claim_candidate",
    );
  });
});

describe("strict wire values and bounded parsing", () => {
  it.each([
    [{ id: "tsk_A" }, "invalid_request_id"],
    [{ id: "ctl_" }, "invalid_request_id"],
    [{ id: "ctl_x/y" }, "invalid_request_id"],
    [{ v: 2 }, "unsupported_version"],
    [{ v: "1" }, "unsupported_version"],
    [{ v: null }, "unsupported_version"],
    [{ requestedAt: "2026-01-02T03:04:05+00:00" }, "invalid_time"],
    [{ requestedAt: "2026-02-29T03:04:05Z" }, "invalid_time"],
    [{ requestedAt: "2026-01-02T03:04:60Z" }, "invalid_time"],
    [{ requestedAt: "2026-01-02T03:04:05.1000Z" }, "invalid_time"],
    [{ requestedAt: 42 }, "invalid_time"],
    [{ nonce: "" }, "invalid_nonce"],
    [{ nonce: "x".repeat(129) }, "invalid_nonce"],
    [{ target: "tsk_A" }, "invalid_target"],
    [{ target: undefined }, "invalid_target"],
    [{ target: null }, "invalid_target"],
    [{ op: "workflow.enable" }, "invalid_target"],
    [{ op: "definition.pause", target: "wrk_A" }, "invalid_target"],
    [{ op: "key.revoke", target: "../key" }, "invalid_target"],
    [{ op: "runtime.stop", target: "a\nb" }, "invalid_target"],
    [{ op: "key.issue", target: " " }, "invalid_target"],
    [{ op: "key.issue", target: "\u0000" }, "invalid_target"],
    [{ op: "key.issue", target: "\u2029" }, "invalid_target"],
    [{ op: "key.issue", target: "가".repeat(86) }, "invalid_target"],
    [{ op: "key.issue", target: "\ud800" }, "invalid_input"],
    [{ op: "plan.approve" }, "unregistered_operation"],
    [{ op: "decision.answer" }, "unregistered_operation"],
    [{ op: "definition.resume" }, "unregistered_operation"],
    [{ op: "__proto__" }, "unregistered_operation"],
    [{ extra: true }, "invalid_input"],
    [{ requester: { pid: 1 } }, "invalid_input"],
    [{ auth: undefined }, "missing_auth"],
    [{ auth: null }, "invalid_auth"],
    [{ auth: { keyId } }, "invalid_auth"],
    [{ auth: { ...signed().auth, extra: "x" } }, "invalid_auth"],
    [{ auth: { ...signed().auth, keyId: "./private" } }, "invalid_auth"],
    [{ auth: { keyId, mac: "F".repeat(64) } }, "invalid_auth"],
    [{ auth: { keyId, mac: "f".repeat(63) } }, "invalid_auth"],
  ] as const)("refuses invalid values %#", (patch, reason) => {
    expect(check(write({ ...signed(), ...patch }))).toMatchObject({ kind: "refused", reason });
  });
  it.each(["1.0", "1e0", "1.00000000000000001"])("rejects ambiguous version %s", (token) => {
    expect(check(Buffer.from(request.toString().replace('"v":1', '"v":' + token)))).toMatchObject({
      reason: "unsupported_version",
    });
  });
  it.each([
    Buffer.alloc(0),
    Buffer.of(0xff),
    Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), request]),
    Buffer.from("[".repeat(7200) + "]".repeat(7200)),
    Buffer.from("{bad"),
    write(null),
    write(1),
    write([]),
    Buffer.from(new SharedArrayBuffer(4)),
  ])("does not evaluate malformed input %#", (bytes) => {
    const reader = source();
    expect(check(bytes, standard, reader)).toMatchObject({
      kind: "refused",
      reason: "invalid_input",
    });
    expect(reader.capability).not.toHaveBeenCalled();
  });
  it("rejects a byte sequence even when replacement decoding would produce a signed label", () => {
    const valid = write(signed({ op: "key.issue", target: "\ufffd" }));
    expect(check(valid).kind).toBe("claim_candidate");
    const i = valid.indexOf(Buffer.from("\ufffd"));
    const invalid = Buffer.concat([
      valid.subarray(0, i),
      Buffer.from([255]),
      valid.subarray(i + 3),
    ]);
    expect(check(invalid)).toMatchObject({ reason: "invalid_input" });
  });
  it("bounds bytes at the exact limit, including whitespace and multibyte fields", () => {
    const bytes = write(signed({ op: "key.issue", target: "가".repeat(85) }));
    const padded = (length: number) =>
      Buffer.concat([bytes, Buffer.alloc(length - bytes.length, 32)]);
    for (const n of [bytes.length, CONTROL_REQUEST_BYTES, MAX_CONTROL_REQUEST_BYTES]) {
      const config = { ...standard, maxRequestBytes: n };
      expect(check(padded(n), config).kind).toBe("claim_candidate");
      expect(check(padded(n + 1), config)).toMatchObject({ reason: "too_large" });
    }
    expect(check(padded(CONTROL_REQUEST_BYTES + 1))).toMatchObject({ reason: "too_large" });
  });
  it.each([
    ['"id":', '"\\u0069d":"ctl_B","id":'],
    ['"op":', '"op":"plan.approve","op":'],
    ['"keyId":', '"keyId":"other","keyId":'],
    ['"mac":', '"m\\u0061c":"other","mac":'],
    ['"auth":', '"auth":{},"auth":'],
  ])("rejects duplicate JSON member %s without ambiguous metadata", (from, to) => {
    const reader = source();
    const result = check(Buffer.from(request.toString().replace(from, to)), standard, reader);
    expect(result).toMatchObject({ kind: "refused", reason: "duplicate_json_key" });
    if (from === '"id":') expect(result).not.toHaveProperty("requestId");
    if (from === '"auth":' || from === '"keyId":') expect(result).not.toHaveProperty("keyId");
    expect(reader.capability).not.toHaveBeenCalled();
  });
  it("preserves quoted punctuation inside the label", () => {
    const target = '"}\\" : {"op": "project.purge"}';
    expect(check(write(signed({ op: "key.issue", target })))).toMatchObject({
      kind: "claim_candidate",
      request: { target },
    });
  });
});

describe("fail-closed dependencies and time policy", () => {
  it.each([-1, 1])("includes both time boundaries for direction %s", (sign) => {
    for (const w of [0, CONTROL_SKEW_MS, MAX_CONTROL_SKEW_MS]) {
      const config = { ...standard, skewMs: w };
      const accepted = check(write(signed({ requestedAt: at(sign * w) })), config);
      expect(accepted).toMatchObject({
        kind: "claim_candidate",
        request: {
          retainNonceThroughMs: Date.parse(now) + Math.max(w, sign * w + MAX_CONTROL_SKEW_MS),
        },
      });
      expect(check(write(signed({ requestedAt: at(sign * (w + 1)) })), config)).toMatchObject({
        kind: "refused",
        reason: "clock_skew",
      });
    }
  });
  it("checks the nonce again even within the same reader lifetime", () => {
    const reader = source();
    expect(check(request, standard, reader).kind).toBe("claim_candidate");
    reader.nonceUsed.mockReturnValue(true);
    expect(check(request, standard, reader)).toEqual({
      kind: "refused",
      reason: "nonce_reused",
      requestId: base.id,
      keyId,
    });
    expect(reader.nonceUsed).toHaveBeenCalledTimes(2);
  });
  it.each([
    { skewMs: -1 },
    { skewMs: null },
    { skewMs: 0.1 },
    { skewMs: MAX_CONTROL_SKEW_MS + 1 },
    { skewMs: NaN },
    { maxRequestBytes: 0 },
    { maxRequestBytes: Infinity },
    { maxRequestBytes: MAX_CONTROL_REQUEST_BYTES + 1 },
    { projectId: "wrong" },
    { now: "broken" },
    { restore: undefined },
    { restore: { ...restored, detectedAt: "broken" } },
    { restore: { ...restored, projectId: other } },
    { restore: { ...restored, freshKeyId: "" } },
    { restore: { ...restored, phase: "unknown" } },
    { mode: "invalid" },
  ])("invalid policy %# cannot admit any command", (change) => {
    const reader = source();
    expect(check(request, { ...standard, ...change } as Verification, reader)).toMatchObject({
      reason: "invalid_context",
    });
    expect(reader.capability).not.toHaveBeenCalled();
  });
  it.each([
    [{ status: "unknown" }, "unknown_key"],
    [{ status: "revoked" }, "revoked_key"],
    [{ ...active, secret: new Uint8Array(31) }, "unavailable"],
    [{ ...active, secret: new Uint8Array(33) }, "unavailable"],
    [{ ...active, secret: new Uint8Array(new SharedArrayBuffer(32)) }, "unavailable"],
    [{ ...active, keyId: "other" }, "unavailable"],
    [{ ...active, projectId: other }, "unavailable"],
    [{ ...active, algorithm: "other" }, "unavailable"],
    [{ ...active, keyVersion: 2 }, "unavailable"],
    [{ ...active, status: "inactive" }, "unavailable"],
  ] as const)("rejects inconsistent key metadata %#", (row, reason) => {
    const reader = source(row as StoredCapability);
    expect(check(request, standard, reader)).toEqual({
      kind: "refused",
      requestId: base.id,
      keyId,
      reason,
    });
    expect(reader.nonceUsed).not.toHaveBeenCalled();
  });
  it.each(["capability", "nonceUsed", "earlierKeysRevoked"] as const)(
    "never copies dependency errors from %s",
    (fn) => {
      const reader = source(afterRestore);
      reader[fn].mockImplementation(() => {
        throw new Error("fixture path and private key");
      });
      for (const options of [standard, hold]) {
        const result = check(resumeBytes, { ...options, restore: restored }, reader);
        expect(result).toEqual({
          kind: options.mode === "held" ? "held" : "refused",
          reason: "unavailable",
          requestId: base.id,
          keyId,
        });
      }
    },
  );
  it("requires definitive answers", () => {
    const reader = source();
    reader.nonceUsed.mockImplementation(() => JSON.parse("null"));
    expect(check(request, standard, reader)).toMatchObject({ reason: "unavailable" });
  });
});

describe("held projects and restoration", () => {
  it.each([
    request,
    write(signed({ op: "project.purge", target: undefined })),
    write({}),
    Buffer.of(0xff),
    Buffer.from(resumeBytes.toString().replace('"op":', '"o\\u0070":"workflow.enable","op":')),
    Buffer.from(resumeBytes.toString().replace('"op":', '"op":"work.cancel","op":')),
    Buffer.alloc(CONTROL_REQUEST_BYTES + 1),
  ])("leaves non-enables or ambiguous mail held %#", (input) => {
    const reader = source();
    expect(check(input, hold, reader)).toEqual({ kind: "held", reason: "project_held" });
    expect(reader.capability).not.toHaveBeenCalled();
    expect(reader.nonceUsed).not.toHaveBeenCalled();
    expect(reader.earlierKeysRevoked).not.toHaveBeenCalled();
  });
  it("reads only a held enable, never consumes its nonce and does not accept it", () => {
    const reader = source();
    expect(check(resumeBytes, hold, reader)).toMatchObject({
      kind: "resume_candidate",
      request: { op: "workflow.enable" },
    });
    expect(reader.nonceUsed).toHaveBeenCalledExactlyOnceWith(projectId, keyId, base.nonce);
    reader.nonceUsed.mockReturnValue(true);
    expect(check(resumeBytes, hold, reader)).toEqual({
      kind: "held",
      reason: "nonce_reused",
      requestId: base.id,
      keyId,
    });
  });
  it.each([
    [write({ ...signed(resume), auth: undefined }), "missing_auth"],
    [write({ ...signed(resume), v: 2 }), "unsupported_version"],
    [write({ ...signed(resume), requestedAt: now }), "bad_mac"],
    [write(signed({ ...resume, requestedAt: at(-CONTROL_SKEW_MS - 1) })), "clock_skew"],
    [
      Buffer.from(resumeBytes.toString().replace('"mac":', '"mac":"x","mac":')),
      "duplicate_json_key",
    ],
  ] as const)("returns interim failure for an invalid enable %#", (bytes, reason) => {
    const reader = source();
    expect(check(bytes, hold, reader)).toMatchObject({ kind: "held", reason });
    expect(reader.nonceUsed).not.toHaveBeenCalled();
  });
  it.each(["recovering", "completed"] as const)(
    "retains the restore time floor when %s",
    (phase) => {
      const reader = source({ status: "revoked" });
      const config = { ...standard, restore: { ...restored, phase } };
      for (const age of [1, MAX_CONTROL_SKEW_MS + 1]) {
        expect(check(write(signed({ requestedAt: at(-age) })), config, reader)).toMatchObject({
          kind: "refused",
          reason: "predates_restore",
        });
      }
      expect(reader.capability).not.toHaveBeenCalled();
      expect(check(request, config, source(afterRestore)).kind).toBe("claim_candidate");
    },
  );
  it.each([0, 1, CONTROL_SKEW_MS - 1])(
    "rejects a prior key even when the nonce was lost and the date is +%d ms",
    (shift) => {
      const before = source();
      const issued = write(signed({ op: "key.issue", target: "new", requestedAt: at(shift) }));
      expect(check(issued, { ...standard, now: at(-1) }, before).kind).toBe("claim_candidate");
      before.nonceUsed.mockReturnValue(true);
      expect(check(issued, standard, before)).toMatchObject({ reason: "nonce_reused" });
      const recovery = { ...restored, freshKeyId: "key_after" };
      const recovered = { ...standard, restore: recovery };
      const after = source();
      for (const phase of ["recovering", "completed"] as const) {
        expect(
          check(issued, { ...recovered, restore: { ...recovery, phase } }, after),
        ).toMatchObject({ kind: "refused", reason: "restore_key_required" });
      }
      expect(check(resumeBytes, { ...hold, restore: recovery }, after)).toMatchObject({
        kind: "held",
        reason: "restore_key_required",
      });
      expect(after.nonceUsed).not.toHaveBeenCalled();
      const fresh = {
        ...active,
        keyId: recovery.freshKeyId,
        restoreKeyId: recovery.freshKeyId,
        secret: new Uint8Array(32).fill(23),
      };
      const signedAgain = write(
        signed(
          { op: "key.issue", target: "new", requestedAt: at(shift) },
          fresh.keyId,
          fresh.secret,
        ),
      );
      expect(check(signedAgain, recovered, source(fresh)).kind).toBe("claim_candidate");
    },
  );
  it("matches the current restoration by evidence, not an equal wall time", () => {
    const options = { ...standard, restore: restored };
    const another = { ...active, restoreKeyId: "key_earlier" };
    for (const fields of [
      {},
      { op: "runtime.stop", target: "runtime_1" },
      { op: "project.purge", target: undefined },
    ]) {
      expect(check(write(signed(fields)), options, source(another))).toMatchObject({
        kind: "refused",
        reason: "restore_key_required",
      });
    }
    const rotated = { ...afterRestore, keyId: "key_next", secret: new Uint8Array(32).fill(17) };
    const fresh = write(signed({}, rotated.keyId, rotated.secret));
    expect(check(fresh, options, source(rotated)).kind).toBe("claim_candidate");
    expect(check(fresh, standard, source(rotated))).toMatchObject({
      reason: "restore_key_required",
    });
    const revoke = write(
      signed({ op: "key.revoke", target: "key_earlier" }, rotated.keyId, rotated.secret),
    );
    expect(check(revoke, options, source(rotated))).toMatchObject({
      reason: "restore_key_required",
    });
  });
  it("preserves the key needed to finish recovery", () => {
    const reader = source(afterRestore);
    const revoke = write(signed({ op: "key.revoke", target: keyId }));
    expect(check(revoke, { ...standard, restore: restored }, reader)).toMatchObject({
      kind: "refused",
      reason: "restore_key_in_use",
    });
    expect(reader.nonceUsed).not.toHaveBeenCalled();
    expect(
      check(revoke, { ...standard, restore: { ...restored, phase: "completed" } }, reader).kind,
    ).toBe("claim_candidate");
  });
  it("bindings for revocation come from the restore itself", () => {
    const bytes = write(signed({ op: "key.revoke", target: "key_missing_file" }));
    const reader = source(afterRestore);
    const policy = { ...standard, restore: { ...restored, freshKeyId: "key_other" } };
    expect(check(bytes, policy, reader)).toMatchObject({
      kind: "refused",
      reason: "restore_key_required",
    });
    expect(reader.nonceUsed).not.toHaveBeenCalled();
    expect(check(bytes, { ...standard, restore: restored }, reader).kind).toBe("claim_candidate");
  });
  it.each([hold, standard])("requires revocation evidence before resume %#", (config) => {
    const reader = source(afterRestore);
    const options = { ...config, restore: restored };
    reader.earlierKeysRevoked.mockReturnValue(false);
    expect(check(resumeBytes, options, reader)).toMatchObject({
      kind: config.mode === "held" ? "held" : "refused",
      reason: "prior_keys_active",
    });
    expect(reader.earlierKeysRevoked).toHaveBeenCalledExactlyOnceWith(restored);
    expect(reader.nonceUsed).not.toHaveBeenCalled();
    reader.earlierKeysRevoked.mockReturnValue(true);
    expect(check(resumeBytes, options, reader).kind).toBe(
      config.mode === "held" ? "resume_candidate" : "claim_candidate",
    );
  });
});
