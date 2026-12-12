import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createWork,
  executeCommand,
  parseProjectId,
  type WorkflowEventEnvelope,
} from "../../src/workflow/domain/index.js";
import {
  prepareCancellationCommit,
  prepareEventCommit,
} from "../../src/workflow/storage/event-log.js";
import {
  inspectCancellationClaim,
  lookupCancellation,
  type CancellationClaim,
  type CancellationSnapshot,
  type OriginalCancellation,
} from "../../src/workflow/storage/cancellation-history.js";
import { readHistory } from "../../src/workflow/storage/work-history.js";
import { commitWork } from "../../src/workflow/storage/work-store.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";
import { at, entityId, mustCommit, mustOk, testDeps } from "./domain/helpers/fixtures.js";

const projectId = mustOk(parseProjectId("prj_Demo")),
  storeSetId = "store-one";
const scope = { projectId, storeSetId };
const keyId = "demoKey";
const now = at("2026-12-02T00:00:01.000Z");
const limits = { maxCommitBytes: 4096, maxLineBytes: 2048, maxRefusalBytes: 2048, maxDepth: 3 };
const unavailable = { kind: "unavailable" };
const failure = {
  kind: "failed",
  code: "commit_id_allocation_failed",
  stage: "before_work_commit",
};
const invalid = { kind: "rejected", code: "invalid_input" };
const terminal = { kind: "rejected", code: "terminal_subject" };
const mismatch = (observedRevision: number) => ({
  kind: "rejected",
  code: "revision_mismatch",
  expectedRevision: 0,
  observedRevision,
});

function common(label: string, correlationId: string) {
  return {
    schemaVersion: 1,
    id: entityId("event", "evt_" + label),
    projectId,
    occurredAt: now,
    actorSource: "unknown",
    correlationId,
    commit: { id: entityId("commit", "cmt_" + label), index: 1, count: 1 },
  } as const;
}
const init = {
  ...common("Init", "setup"),
  actorSource: "adde_self",
  type: "store_set_initialized",
  payload: { storeSetId },
} as const;

function workflow(label = "A") {
  const deps = testDeps("Work" + label),
    correlationId = "request-" + label;
  const creation = mustCommit(
    createWork(deps, {
      kind: "create_work",
      projectId,
      source: { kind: "markdown", documentId: "guide" },
      title: "Check examples",
      objective: "Compare two lines",
      correlationId,
      meta: { now, actorSource: "human_local" },
    }),
  );
  const plan = mustCommit(
    executeCommand(deps, creation.aggregate, {
      kind: "start_planning",
      expectedRevision: creation.aggregate.work.revision,
      meta: { now, actorSource: "adde_self" },
    }),
  );
  const target = creation.aggregate.work.id;
  function request(name: string) {
    const requestId = entityId("controlRequest", "ctl_" + name);
    const query: OriginalCancellation = { ...scope, requestId, op: "work.cancel", target };
    const acceptance = {
      ...common("Accept" + name, correlationId),
      type: "control_request_accepted",
      payload: { op: "work.cancel", requestId, target, keyId },
    } as const;
    const claim = { kind: "original", ...query, acceptanceId: acceptance.id, keyId } as const;
    const completion = (outcome: unknown) =>
      ({
        ...common("Done" + name, correlationId),
        type: "control_request_completed",
        causationId: acceptance.id,
        payload: { v: 1, outcome },
      }) as const;
    const cancel = {
      kind: "cancel_work",
      expectedRevision: plan.aggregate.work.revision,
      meta: { now, actorSource: "unknown", causationId: acceptance.id },
      origin: {
        kind: "control_request",
        actorSource: "unknown",
        controlRequestId: requestId,
        keyId,
      },
    } as const;
    const result = mustCommit(executeCommand(deps, plan.aggregate, cancel));
    const effect = result.commit.events[0];
    if (!effect || effect.type !== "work_canceled" || result.commit.events.length !== 1)
      throw Error("fixture expected one effect");
    const success = {
      kind: "succeeded",
      state: result.aggregate.work.state,
      revision: result.aggregate.work.revision,
      commitId: result.commit.id,
    };
    const completed = completion(success);
    const response = {
      v: 1,
      projectId,
      requestId,
      type: completed.type,
      eventId: completed.id,
      outcome: success,
    };
    const replay = (index: number) => {
      const tag = "Replay" + name + index;
      const event = {
        ...common(tag, "evt_" + tag),
        type: "control_request_refused",
        payload: { requestId, keyId, reason: "nonce_reused" },
      } as const;
      const binding = { ...scope, kind: "replay", requestId, keyId, refusalId: event.id } as const;
      const answer = {
        v: 1,
        projectId,
        requestId,
        type: event.type,
        eventId: event.id,
        outcome: { code: "nonce_reused" },
      };
      return { event, binding, answer };
    };
    return {
      query,
      claim,
      acceptance,
      completion,
      cancel,
      result,
      effect,
      success,
      completed,
      response,
      replay,
    };
  }
  const first = request(label);
  const start = [init, ...creation.commit.events, ...plan.commit.events];
  return {
    deps,
    creation,
    plan,
    request,
    start,
    ...first,
    all: [...start, first.acceptance, first.effect, first.completed],
  };
}

function snapshot(events: readonly WorkflowEventEnvelope[]): CancellationSnapshot {
  const last = events.at(-1)!;
  const prefix = Buffer.concat(
    events.map(
      (event) =>
        mustOk(
          event.type === "work_created" ||
            event.type === "work_planning_started" ||
            event.type === "store_set_initialized"
            ? prepareEventCommit([event], projectId, limits)
            : prepareCancellationCommit(event, projectId, limits),
        ).bytes,
    ),
  );
  const identity = "observed-file";
  return {
    identity,
    prefix,
    boundary: {
      ...scope,
      eventId: last.id,
      position: events.length - 1,
      receiptSha256: null,
      anchor: {
        end: prefix.length,
        identity,
        lastCommitId: last.commit.id,
        sha256: createHash("sha256").update(prefix).digest("hex"),
      },
    },
  };
}
function access(s: CancellationSnapshot) {
  return { canReadHistory: vi.fn(() => true), confirmed: vi.fn(() => s) };
}
function check(claim: CancellationClaim, events: readonly WorkflowEventEnvelope[]) {
  return inspectCancellationClaim(claim, snapshot(events));
}

describe("confirmed cancellation outcomes", () => {
  it("cannot write a valid domain cancellation through the ordinary Work entry point", async (t) => {
    const f = workflow();
    const root = openTestDirectory(t.onTestFinished);
    const open = vi.fn(() => {
      throw Error("unexpected access");
    });
    const result = await commitWork(
      { DatabaseSync: open },
      {
        ...scope,
        projectSlug: "example",
        setOperation: "clear",
        configRoot: root,
        vaultRoot: root,
        writeLimits: limits,
        maxAppendBytes: 8192,
        maxSegmentBytes: 32768,
      },
      {
        basis: null,
        commit: f.result.commit,
        expected: {
          revision: f.plan.aggregate.work.revision,
          commitSeq: f.plan.aggregate.commitSeq,
        },
      },
    );
    expect(result).toStrictEqual({ ok: false, error: "unsupported_work_commit" });
    expect(open).not.toHaveBeenCalled();
  });
  it("can observe either live revision when planning followed acceptance", () => {
    const f = workflow();
    for (const revision of [1, 2]) {
      const outcome = mismatch(revision);
      const events = [
        init,
        ...f.creation.commit.events,
        f.acceptance,
        ...f.plan.commit.events,
        f.completion(outcome),
      ];
      expect(check(f.claim, events)).toStrictEqual({
        kind: "completed",
        response: { ...f.response, outcome },
      });
    }
  });
  it("misses a new submission when the recorded effect is for another acceptance", async () => {
    const f = workflow(),
      b = f.request("B");
    const events = [...f.start, f.acceptance, b.acceptance, f.effect, f.completed];
    const data = snapshot(events);
    expect(inspectCancellationClaim(b.claim, data)).toStrictEqual({ kind: "accepted" });
    expect(await lookupCancellation(b.query, access(data))).toEqual(unavailable);
    expect(inspectCancellationClaim(f.claim, data)).toStrictEqual({
      kind: "completed",
      response: f.response,
    });
  });
  it("retains the real domain effect, then reads the same six fields without a nonce or a new event", async () => {
    const f = workflow(),
      data = snapshot(f.all),
      source = access(data),
      before = Buffer.from(data.prefix);
    expect(f.success).toMatchObject({ state: "CANCELED", revision: 3 });
    expect(f.effect.causationId).toBe(f.acceptance.id);
    expect(inspectCancellationClaim(f.claim, data)).toStrictEqual({
      kind: "completed",
      response: f.response,
    });
    for (let i = 0; i < 2; i++)
      expect(await lookupCancellation(f.query, source)).toStrictEqual({
        kind: "found",
        response: f.response,
      });
    expect(source.canReadHistory).toHaveBeenCalledTimes(2);
    expect(source.confirmed).toHaveBeenCalledTimes(2);
    expect(source.confirmed).toHaveBeenCalledWith(scope);
    expect(data.prefix).toEqual(before);
    expect(() => readHistory(data.prefix, projectId, storeSetId)).toThrow("unsupported_event_type");
  });
  it("keeps an acceptance and an applied effect distinct without publishing either", async () => {
    const f = workflow(),
      entries = [...f.start, f.acceptance];
    const just = snapshot(entries),
      changed = snapshot([...entries, f.effect]);
    expect(inspectCancellationClaim(f.claim, just)).toStrictEqual({ kind: "accepted" });
    expect(inspectCancellationClaim(f.claim, changed)).toStrictEqual({
      kind: "canceled",
      effect: f.success,
    });
    for (const s of [just, changed])
      expect(await lookupCancellation(f.query, access(s))).toEqual(unavailable);
  });
  it("returns each replay's own refusal in reverse order and preserves the original", async () => {
    const f = workflow(),
      a = f.replay(1),
      b = f.replay(2);
    const data = snapshot([...f.start, f.acceptance, a.event, f.effect, f.completed, b.event]);
    for (const { binding, answer } of [b, a]) {
      expect(inspectCancellationClaim(binding, data)).toStrictEqual({
        kind: "refused",
        response: answer,
      });
      expect(inspectCancellationClaim({ ...binding, refusalId: f.acceptance.id }, data)).toEqual(
        unavailable,
      );
      expect(inspectCancellationClaim({ ...binding, keyId: "other" }, data)).toEqual(unavailable);
    }
    expect(await lookupCancellation(f.query, access(data))).toStrictEqual({
      kind: "found",
      response: f.response,
    });
    expect(inspectCancellationClaim(f.claim, data)).toStrictEqual({
      kind: "completed",
      response: f.response,
    });
    expect(inspectCancellationClaim({ ...f.claim, acceptanceId: a.event.id }, data)).toEqual(
      unavailable,
    );
  });
  it("never infers an earlier acceptance from an independent refusal", async () => {
    const f = workflow(),
      r = f.replay(1),
      s = snapshot([init, r.event]);
    expect(inspectCancellationClaim(r.binding, s)).toStrictEqual({
      kind: "refused",
      response: r.answer,
    });
    expect(await lookupCancellation(f.query, access(s))).toEqual(unavailable);
  });
  it.for([invalid, failure, mismatch(2)])(
    "returns a stored refusal or failure unaltered %#",
    async (outcome) => {
      const f = workflow(),
        s = snapshot([...f.start, f.acceptance, f.completion(outcome)]);
      const response = { ...f.response, outcome };
      expect(inspectCancellationClaim(f.claim, s)).toStrictEqual({ kind: "completed", response });
      expect(await lookupCancellation(f.query, access(s))).toStrictEqual({
        kind: "found",
        response,
      });
    },
  );
  it("keeps the actual judgment revision when another request cancels before completion", async () => {
    const a = workflow(),
      b = a.request("B");
    const verdict = executeCommand(a.deps, a.plan.aggregate, { ...a.cancel, expectedRevision: 0 });
    expect(verdict).toMatchObject({ kind: "rejected", rejection: { reason: "revision_mismatch" } });
    const outcome = mismatch(a.plan.aggregate.work.revision);
    const entries = [
      ...a.start,
      a.acceptance,
      b.acceptance,
      b.effect,
      b.completed,
      a.completion(outcome),
    ];
    expect(check(a.claim, entries)).toStrictEqual({
      kind: "completed",
      response: { ...a.response, outcome },
    });
    expect(await lookupCancellation(b.query, access(snapshot(entries)))).toStrictEqual({
      kind: "found",
      response: b.response,
    });
  });
  it("allows input rejection before the terminal check and only live revisions for mismatch", () => {
    const f = workflow(),
      b = f.request("Second"),
      entries = [...f.all, b.acceptance];
    expect(executeCommand(f.deps, f.result.aggregate, b.cancel)).toMatchObject({
      kind: "rejected",
      rejection: { reason: "terminal_subject" },
    });
    for (const outcome of [terminal, invalid]) {
      expect(check(b.claim, [...entries, b.completion(outcome)])).toStrictEqual({
        kind: "completed",
        response: { ...b.response, outcome },
      });
    }
    for (const outcome of [failure, mismatch(2), mismatch(3)]) {
      expect(check(b.claim, [...entries, b.completion(outcome)])).toEqual(unavailable);
    }
  });
  it("does not confuse two independent works or their correlations", async () => {
    const a = workflow(),
      b = workflow("Other");
    const s = snapshot([
      ...a.start,
      ...b.start.slice(1),
      a.acceptance,
      b.acceptance,
      b.effect,
      a.effect,
      b.completed,
      a.completed,
    ]);
    for (const f of [a, b]) {
      expect(await lookupCancellation(f.query, access(s))).toStrictEqual({
        kind: "found",
        response: f.response,
      });
    }
    expect(await lookupCancellation({ ...a.query, target: b.query.target }, access(s))).toEqual(
      unavailable,
    );
  });
  it("denies access before matching or reading, including when the policy is unavailable", async () => {
    const f = workflow(),
      confirmed = vi.fn(() => snapshot(f.all));
    for (const canReadHistory of [
      () => false,
      () => {
        throw Error("sensitive");
      },
      async () => Promise.reject(new Error("private")),
    ]) {
      for (const requestId of [f.query.requestId, entityId("controlRequest", "ctl_Else")]) {
        expect(
          await lookupCancellation({ ...f.query, requestId }, { canReadHistory, confirmed }),
        ).toStrictEqual({ kind: "denied" });
      }
    }
    expect(confirmed).not.toHaveBeenCalled();
  });
  it("checks permission on each read and reports lost evidence without the raw error", async () => {
    const f = workflow(),
      reader = access(snapshot(f.all));
    reader.confirmed.mockImplementationOnce(() => {
      throw Error("private file path");
    });
    expect(await lookupCancellation(f.query, reader)).toStrictEqual(unavailable);
    reader.canReadHistory.mockReturnValue(false);
    expect(await lookupCancellation(f.query, reader)).toStrictEqual({ kind: "denied" });
    expect(reader.confirmed).toHaveBeenCalledTimes(1);
  });
  it("does not guess which acceptance to return when a second acceptance shares the tuple", async () => {
    const f = workflow(),
      other = f.request("Other"),
      another = { ...other.acceptance, payload: f.acceptance.payload };
    const data = snapshot([...f.all, another]);
    expect(await lookupCancellation(f.query, access(data))).toEqual(unavailable);
    expect(inspectCancellationClaim(f.claim, data)).toStrictEqual({
      kind: "completed",
      response: f.response,
    });
  });
  it("checks the entire scope and the original receipt rather than a key alone", async () => {
    const f = workflow(),
      s = snapshot(f.all);
    for (const patch of [
      { requestId: entityId("controlRequest", "ctl_else") },
      { target: entityId("work", "wrk_other") },
      { storeSetId: "elsewhere" },
      { projectId: mustOk(parseProjectId("prj_Other")) },
    ]) {
      expect(await lookupCancellation({ ...f.query, ...patch }, access(s))).toEqual(unavailable);
      expect(inspectCancellationClaim({ ...f.claim, ...patch }, s)).toEqual(unavailable);
    }
    expect(inspectCancellationClaim({ ...f.claim, keyId: "other" }, s)).toEqual(unavailable);
  });
  it("requires a privately owned byte range for verification and folding", async () => {
    const f = workflow();
    const s = snapshot(f.all);
    const prefix = Buffer.from(new SharedArrayBuffer(s.prefix.length));
    prefix.set(s.prefix);
    const shared = { ...s, prefix };
    expect(inspectCancellationClaim(f.claim, shared)).toEqual(unavailable);
    expect(await lookupCancellation(f.query, access(shared))).toEqual(unavailable);
    expect(
      await lookupCancellation(f.query, access({ ...s, prefix: Buffer.from(prefix) })),
    ).toStrictEqual({
      kind: "found",
      response: f.response,
    });
  });
  it("will not extend a queue confirmation to a newer or torn log tail", async () => {
    const f = workflow(),
      s = snapshot(f.all),
      { boundary, prefix } = s,
      { anchor } = boundary;
    const changed = Buffer.from(prefix);
    changed[0] = 0x20;
    const cases = [
      { ...s, prefix: changed },
      { ...s, identity: "different" },
      { ...s, prefix: prefix.subarray(0, prefix.length - 1) },
      { ...s, prefix: Buffer.concat([prefix, Buffer.from("x")]) },
      { ...s, boundary: { ...boundary, eventId: f.acceptance.id } },
      { ...s, boundary: { ...boundary, position: boundary.position - 1 } },
      { ...s, boundary: { ...boundary, anchor: { ...anchor, lastCommitId: f.effect.commit.id } } },
      { ...s, boundary: { ...boundary, anchor: { ...anchor, end: anchor.end + 1 } } },
      { ...s, boundary: { ...boundary, anchor: { ...anchor, sha256: "0".repeat(64) } } },
      { ...s, boundary: { ...boundary, storeSetId: "unrelated" } },
      { ...s, boundary: { ...boundary, projectId: mustOk(parseProjectId("prj_Other")) } },
      snapshot([{ ...init, payload: { storeSetId: "changed" } }, ...f.all.slice(1)]),
    ];
    for (const data of cases) {
      expect(inspectCancellationClaim(f.claim, data)).toEqual(unavailable);
      expect(await lookupCancellation(f.query, access(data))).toEqual(unavailable);
    }
  });
  it("rejects impossible histories even with matching physical digests and cursors", async () => {
    const f = workflow(),
      other = f.request("B");
    const { acceptance, effect, completed, success } = f;
    const start = [...f.start, acceptance];
    const changedOrigin = (values: Record<string, string>) => ({
      ...effect,
      payload: { origin: { ...effect.payload.origin, ...values } },
    });
    const cases: ReadonlyArray<readonly WorkflowEventEnvelope[]> = [
      [init, acceptance],
      [...f.start, effect],
      [...f.start, completed],
      [...start, completed],
      [...start, f.completion(terminal)],
      [...start, f.completion(mismatch(1))],
      [...start, f.completion(mismatch(3))],
      [...start, effect, f.completion(failure)],
      [...start, effect, f.completion(invalid)],
      [...start, effect, f.completion(terminal)],
      [...start, effect, f.completion(mismatch(2))],
      [...start, effect, f.completion({ ...success, revision: 2 })],
      [...start, effect, f.completion({ ...success, commitId: completed.commit.id })],
      [...start, { ...effect, workId: entityId("work", "wrk_Else") }, completed],
      [...start, changedOrigin({ keyId: "wrong" }), completed],
      [...start, changedOrigin({ controlRequestId: "ctl_B" }), completed],
      [...start, { ...effect, causationId: other.acceptance.id }, completed],
      [...start, { ...effect, correlationId: "wrong" }, completed],
      [...start, effect, { ...completed, causationId: effect.id }],
      [...start, effect, { ...completed, correlationId: "wrong" }],
      [...f.start, { ...acceptance, correlationId: "wrong" }, effect, completed],
      [...start, effect, { ...effect, ...common("Duplicate", effect.correlationId) }],
      [...f.all, { ...completed, ...common("Duplicate", completed.correlationId) }],
      [...start, f.completion(invalid), effect],
      [...f.all, other.acceptance, other.effect, other.completed],
      [...start, effect, { ...completed, id: effect.id }],
      [...start, effect, { ...completed, commit: acceptance.commit }],
      [...start, effect, { ...completed, causationId: other.acceptance.id }, other.acceptance],
    ];
    for (const [index, events] of cases.entries()) {
      const s = snapshot(events);
      expect(inspectCancellationClaim(f.claim, s), "claim " + index).toEqual(unavailable);
      expect(await lookupCancellation(f.query, access(s)), "lookup " + index).toEqual(unavailable);
    }
  });
});
