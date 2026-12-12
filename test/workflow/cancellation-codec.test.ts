import { describe, expect, it, vi } from "vitest";
import { parseProjectId } from "../../src/workflow/domain/index.js";
import { decodeStoredEvent, encodeStoredEvent } from "../../src/workflow/storage/event-codec.js";
import {
  prepareCancellationCommit,
  prepareEventCommit,
  scanEventLog,
} from "../../src/workflow/storage/event-log.js";
import { mustOk } from "./domain/helpers/fixtures.js";

const project = mustOk(parseProjectId("prj_demo1"));
const limits = { maxLineBytes: 4096, maxCommitBytes: 8192, maxRefusalBytes: 2048, maxDepth: 3 };
const shared = {
  schemaVersion: 1,
  projectId: project,
  occurredAt: "2026-12-02T00:00:00.000Z",
  actorSource: "unknown",
  correlationId: "wrk_demo1",
};
const commit = (id: string) => ({ id: "cmt_" + id, index: 1, count: 1 });
const requestId = "ctl_cancel01",
  keyId = "demoKey01";
const accepted = {
  ...shared,
  id: "evt_accept01",
  type: "control_request_accepted",
  commit: commit("accept01"),
  payload: { requestId, op: "work.cancel", target: "wrk_demo1", keyId },
};
const origin = {
  kind: "control_request",
  actorSource: "unknown",
  controlRequestId: requestId,
  keyId,
};
const effect = {
  ...shared,
  id: "evt_cancel01",
  type: "work_canceled",
  workId: "wrk_demo1",
  causationId: accepted.id,
  occurredAt: "2026-12-02T00:00:01.000Z",
  commit: commit("cancel01"),
  payload: { origin },
};
const success = { kind: "succeeded", state: "CANCELED", revision: 3, commitId: effect.commit.id };
const mismatch = {
  kind: "rejected",
  code: "revision_mismatch",
  expectedRevision: 0,
  observedRevision: 2,
};
const failed = { kind: "failed", code: "commit_id_allocation_failed", stage: "before_work_commit" };
function completed(outcome: unknown = success) {
  return {
    ...shared,
    id: "evt_done01",
    type: "control_request_completed",
    causationId: accepted.id,
    occurredAt: "2026-12-02T00:00:02.000Z",
    commit: commit("done01"),
    payload: { v: 1, outcome },
  };
}
const refused = {
  ...shared,
  id: "evt_refuse01",
  correlationId: "evt_refuse01",
  type: "control_request_refused",
  commit: commit("refuse01"),
  payload: { requestId, keyId, reason: "nonce_reused" },
};
const examples = [
  accepted,
  effect,
  completed(),
  completed(mismatch),
  completed(failed),
  completed({ kind: "rejected", code: "terminal_subject" }),
  completed({ kind: "rejected", code: "invalid_input" }),
  refused,
];
const invalid = { ok: false };
const prepare = (value: unknown) => prepareCancellationCommit(value, project, limits);
const decode = (value: string) => decodeStoredEvent(value, project, "with_cancellations");

describe("storage of the first control cancellation", () => {
  it.for(examples)("round trips the exact stored fields in case %#", (input) => {
    const result = mustOk(prepare(input));
    expect(result.id).toBe(input.commit.id);
    const line = result.bytes.toString("utf8");
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trimEnd()).not.toContain("\n");
    expect(mustOk(decode(line))).toStrictEqual(input);
    expect(scanEventLog(result.bytes, project, "with_cancellations")).toMatchObject({
      commits: [{ id: input.commit.id, events: [input] }],
      verifiedEnd: result.bytes.length,
      interruptedLine: null,
      issue: null,
    });
    expect(encodeStoredEvent(input, project)).toEqual({
      ok: false,
      error: "unsupported_event_type",
    });
    expect(prepareEventCommit([input], project)).toEqual({
      ok: false,
      error: "unsupported_event_type",
    });
    expect(scanEventLog(result.bytes, project).issue?.code).toBe("unsupported_event_type");
  });
  it("does not turn a regular initialization into a cancellation", () => {
    expect(
      prepare({
        ...shared,
        id: "evt_Init",
        type: "store_set_initialized",
        commit: commit("Init"),
        payload: { storeSetId: "example" },
      }),
    ).toMatchObject(invalid);
  });
  it.for([
    { ...accepted, actorSource: "human_local" },
    { ...accepted, actor: { kind: "user", id: "example" } },
    { ...accepted, workId: "wrk_demo1" },
    { ...accepted, causationId: "evt_Other" },
    { ...accepted, commit: { ...accepted.commit, count: 2 } },
    { ...accepted, projectId: "prj_else" },
    { ...accepted, payload: { ...accepted.payload, target: "bad" } },
    { ...accepted, payload: { ...accepted.payload, requestId: "tsk_else" } },
    { ...accepted, payload: { ...accepted.payload, keyId: "not a key" } },
    { ...accepted, payload: { ...accepted.payload, op: "task.cancel" } },
    { ...accepted, payload: { ...accepted.payload, nonce: "extra" } },
    { ...accepted, payload: { ...accepted.payload, auth: { mac: "extra" } } },
    { ...effect, workId: null },
    { ...effect, causationId: "cmt_Unknown" },
    { ...effect, causationId: effect.id },
    { ...effect, payload: { origin: { ...origin, kind: "vault_signal" } } },
    { ...effect, payload: { origin: { ...origin, actorSource: "human_local" } } },
    { ...effect, payload: { origin: { ...origin, controlRequestId: "no" } } },
    { ...effect, payload: { origin: { ...origin, keyId: "" } } },
    { ...effect, payload: { origin: { ...origin, reason: "original text" } } },
    { ...effect, payload: { origin, other: true } },
    { ...completed(), causationId: "bad" },
    { ...completed(), workId: "wrk_demo1" },
    { ...completed(), payload: { v: 2, outcome: success } },
    { ...completed(), payload: { v: 1, outcome: success, requestId } },
    { ...completed(), payload: { outcome: success } },
    { ...refused, causationId: accepted.id },
    { ...refused, correlationId: "" },
    { ...refused, correlationId: accepted.id },
    { ...refused, correlationId: accepted.correlationId },
    { ...refused, correlationId: "evt_another" },
    { ...refused, payload: { ...refused.payload, reason: "bad_mac" } },
    { ...refused, payload: { ...refused.payload, effect: effect.id } },
    { ...refused, payload: { reason: "nonce_reused", requestId } },
  ])("rejects unsupported envelope or extra evidence %#", (entry) => {
    expect(prepare(entry)).toMatchObject(invalid);
    expect(decode(JSON.stringify(entry))).toMatchObject(invalid);
  });
  it.for([
    null,
    [],
    {},
    { kind: "succeeded" },
    { ...success, kind: "success" },
    { ...success, state: "ACTIVE" },
    { ...success, revision: -1 },
    { ...success, revision: 1.1 },
    { ...success, revision: 2 ** 53 },
    { ...success, commitId: effect.id },
    { ...success, code: "revision_mismatch" },
    { ...mismatch, observedRevision: 0 },
    { ...mismatch, expectedRevision: -1 },
    { ...mismatch, observedRevision: 2 ** 53 },
    { ...mismatch, code: "terminal_subject" },
    { kind: "rejected", code: "revision_mismatch" },
    { kind: "rejected", code: "invalid_input", detail: "unsafe" },
    { kind: "rejected", code: "other" },
    { ...failed, code: "not_registered" },
    { ...failed, stage: "after_work_commit" },
    { ...failed, message: "raw" },
  ])("rejects contradictory or unmasked outcomes %#", (outcome) => {
    expect(prepare(completed(outcome))).toMatchObject(invalid);
    expect(decode(JSON.stringify(completed(outcome)))).toMatchObject(invalid);
  });
  it.for([
    "-0",
    "0.0",
    "0e0",
    "0.0000000000000000001",
    "1e-400",
    "9007199254740992",
    "0.99999999999999999",
  ])("checks the stored revision token %s before rounding", (token) => {
    const line = JSON.stringify(completed(mismatch)).replace(
      '"expectedRevision":0',
      '"expectedRevision":' + token,
    );
    expect(decode(line)).toMatchObject(invalid);
  });
  it("retains a zero revision and the maximum representable integer", () => {
    const item = completed({ ...mismatch, observedRevision: Number.MAX_SAFE_INTEGER });
    expect(mustOk(decode(mustOk(prepare(item)).bytes.toString()))).toStrictEqual(item);
    expect(prepare(completed({ ...mismatch, expectedRevision: -0 }))).toMatchObject(invalid);
  });
  it("detects a duplicate nested key and an inexact result version", () => {
    const line = JSON.stringify(completed());
    expect(decode(line.replace('"revision":3', '"revision":3,"revi\\u0073ion":3'))).toEqual({
      ok: false,
      error: "duplicate_json_key",
    });
    expect(decode(line.replace('"v":1', '"v":1.0000000000000001'))).toMatchObject(invalid);
    expect(decode(line.replace('"revision":3', '"revision":3.0000000000000001'))).toMatchObject(
      invalid,
    );
  });
  it("does not invoke getters, proxy traps or hidden metadata", () => {
    const get = vi.fn(() => 3);
    const getter = Object.defineProperty({ ...success }, "revision", { get, enumerable: true });
    const ownKeys = vi.fn(() => []);
    const proxy = new Proxy(success, { ownKeys });
    const hidden = Object.defineProperty({ ...success }, "secret", { value: "raw" });
    const toJSON = vi.fn(() => success);
    for (const outcome of [
      getter,
      hidden,
      proxy,
      { ...success, toJSON },
      { ...success, [Symbol("x")]: true },
    ])
      expect(prepare(completed(outcome))).toMatchObject(invalid);
    expect(get).not.toHaveBeenCalled();
    expect(ownKeys).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
  });
  it.for([
    refused,
    { ...completed(mismatch), correlationId: "거절-π🙂" },
    completed({ kind: "rejected", code: "terminal_subject" }),
    completed({ kind: "rejected", code: "invalid_input" }),
  ])("charges the LF and UTF-8 bytes to the whole refusal %#", (input) => {
    const bytes = mustOk(prepare(input)).bytes;
    const size = bytes.length;
    const exact = { maxLineBytes: size, maxCommitBytes: size, maxRefusalBytes: size, maxDepth: 3 };
    expect(mustOk(prepareCancellationCommit(input, project, exact)).bytes).toEqual(bytes);
    for (const [field, error] of [
      ["maxLineBytes", "event_bytes_exceeded"],
      ["maxCommitBytes", "result_bytes_exceeded"],
      ["maxRefusalBytes", "refusal_bytes_exceeded"],
    ] as const) {
      expect(
        prepareCancellationCommit(input, project, { ...exact, [field]: size - 1 }),
      ).toStrictEqual({ ok: false, error });
    }
  });
  it("charges only persisted refusals to the refusal budget and guards depth and accessors", () => {
    for (const input of [accepted, effect, completed(), completed(failed)]) {
      expect(
        prepareCancellationCommit(input, project, { ...limits, maxRefusalBytes: 1 }),
      ).toMatchObject({ ok: true });
    }
    expect(prepareCancellationCommit(completed(), project, { ...limits, maxDepth: 2 })).toEqual({
      ok: false,
      error: "event_depth_exceeded",
    });
    const get = vi.fn(() => 1);
    expect(
      prepareCancellationCommit(
        refused,
        project,
        Object.defineProperty({ ...limits }, "maxRefusalBytes", { get }),
      ),
    ).toMatchObject(invalid);
    expect(get).not.toHaveBeenCalled();
  });
  it.for([0, -1, 0.5, Infinity, NaN, 2 ** 53])(
    "rejects a bad refusal budget %#",
    (maxRefusalBytes) => {
      expect(prepareCancellationCommit(refused, project, { ...limits, maxRefusalBytes })).toEqual({
        ok: false,
        error: "invalid_write_limits",
      });
    },
  );
});
