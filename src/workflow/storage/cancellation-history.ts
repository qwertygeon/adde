import { types } from "node:util";
import {
  evolveCommit,
  isTerminalWorkState,
  parseProjectId,
  type ControlRequestId,
  type EventId,
  type ProjectId,
  type WorkId,
  type WorkRecord,
} from "../domain/index.js";
import type {
  CancellationAccepted,
  CancellationCompleted,
  CancellationEffect,
  CancellationOutcome,
  ReplayRefused,
} from "./cancellation-codec.js";
import { entity } from "./event-fields.js";
import { fail } from "./store-files.js";
import { verifyAnchor } from "./store-initialization.js";
import { applyOrdinaryCommit, validatedCommits, type StoredWork } from "./work-history.js";
import { verifyBoundary, type WorkBoundary } from "./work-intent.js";

type Scope = Pick<WorkBoundary, "projectId" | "storeSetId">;

/** Only the storage layer supplies this snapshot, including the independently read queue boundary. */
export interface CancellationSnapshot {
  readonly boundary: WorkBoundary;
  readonly identity: string;
  readonly prefix: Buffer;
}

type Success = Extract<CancellationOutcome, { kind: "succeeded" }>;
interface Acceptance {
  readonly event: CancellationAccepted;
  readonly initialRevision: number;
  readonly terminalAtAcceptance: boolean;
  readonly effect?: Success;
  readonly completion?: CancellationCompleted;
}
interface Evidence extends Scope {
  readonly accepted: ReadonlyMap<string, Acceptance>;
  readonly refused: ReadonlyMap<string, ReplayRefused>;
}

function applyEffect(record: Acceptance, effect: CancellationEffect, current: StoredWork) {
  const { target, requestId, keyId } = record.event.payload;
  const { origin } = effect.payload;
  if (
    record.effect ||
    isTerminalWorkState(current.aggregate.work.state) ||
    effect.workId !== target ||
    origin.controlRequestId !== requestId ||
    origin.keyId !== keyId
  )
    fail("invalid_work_state");
  const aggregate = evolveCommit(current.aggregate, [effect]);
  const { state, revision } = aggregate.work;
  if (state !== "CANCELED" || !Number.isSafeInteger(revision)) fail("invalid_work_state");
  const success: Success = { kind: "succeeded", state, revision, commitId: effect.commit.id };
  return { aggregate, success };
}

function checkCompletion(record: Acceptance, event: CancellationCompleted, work: WorkRecord) {
  const { outcome } = event.payload;
  if (outcome.kind === "succeeded") {
    if (record.effect?.commitId !== outcome.commitId || record.effect.revision !== outcome.revision)
      fail("invalid_work_state");
    return;
  }
  if (record.effect) fail("invalid_work_state");
  // Another request can cancel this Work between judgment and recording the result.
  if (outcome.kind === "failed") {
    if (record.terminalAtAcceptance) fail("invalid_work_state");
    return;
  }
  // The domain checks input shape before checking whether the Work is terminal.
  if (outcome.code === "invalid_input") return;
  const terminal = isTerminalWorkState(work.state);
  if (outcome.code === "terminal_subject") {
    if (!terminal) fail("invalid_work_state");
    return;
  }
  // Each ordinary Work commit advances exactly one revision. Control entries advance none.
  const lastLive = terminal ? work.revision - 1 : work.revision;
  if (outcome.observedRevision < record.initialRevision || outcome.observedRevision > lastLive)
    fail("invalid_work_state");
}

function readEvidence(scope: Scope, snapshot: CancellationSnapshot): Evidence {
  const { projectId, storeSetId } = scope;
  const { boundary, identity, prefix } = snapshot;
  if (
    typeof projectId !== "string" ||
    !parseProjectId(projectId).ok ||
    typeof storeSetId !== "string" ||
    !storeSetId ||
    typeof identity !== "string" ||
    !identity ||
    boundary.projectId !== projectId ||
    boundary.storeSetId !== storeSetId ||
    !Buffer.isBuffer(prefix) ||
    types.isSharedArrayBuffer(prefix.buffer)
  )
    fail("store_set_diverged");
  verifyAnchor(prefix, identity, boundary.anchor);
  const commits = validatedCommits(prefix, projectId, storeSetId, "with_cancellations");
  const works = new Map<WorkId, StoredWork>();
  verifyBoundary(boundary, {
    projectId,
    storeSetId,
    commits,
    events: commits.flatMap((c) => c.events),
    works,
  });
  const accepted = new Map<string, Acceptance>(),
    refused = new Map<string, ReplayRefused>();
  for (const commit of commits.slice(1)) {
    const event = commit.events[0];
    if (!event || event.type === "store_set_initialized") fail("invalid_work_state");
    if (event.type === "work_created" || event.type === "work_planning_started") {
      applyOrdinaryCommit(works, commit);
      continue;
    }
    if (event.type === "control_request_refused") {
      refused.set(event.id, event);
      continue;
    }
    if (event.type === "control_request_accepted") {
      const work = works.get(event.payload.target)?.aggregate.work;
      if (!work || event.correlationId !== work.correlationId) fail("invalid_work_state");
      accepted.set(event.id, {
        event,
        initialRevision: work.revision,
        terminalAtAcceptance: isTerminalWorkState(work.state),
      });
      continue;
    }
    const record = accepted.get(event.causationId);
    if (!record || record.completion || record.event.correlationId !== event.correlationId)
      fail("invalid_work_state");
    const { target } = record.event.payload;
    const current = works.get(target);
    if (!current) fail("invalid_work_state");
    if (event.type === "work_canceled") {
      const { aggregate, success } = applyEffect(record, event, current);
      works.set(target, { ...current, aggregate });
      accepted.set(event.causationId, { ...record, effect: success });
    } else {
      checkCompletion(record, event, current.aggregate.work);
      accepted.set(event.causationId, { ...record, completion: event });
    }
  }
  return { projectId, storeSetId, accepted, refused };
}

export interface OriginalCancellation extends Scope {
  readonly op: "work.cancel";
  readonly target: WorkId;
  readonly requestId: ControlRequestId;
}

export type CancellationClaim =
  | (OriginalCancellation & {
      readonly kind: "original";
      readonly acceptanceId: EventId;
      readonly keyId: string;
    })
  | (Scope & {
      readonly kind: "replay";
      readonly refusalId: EventId;
      readonly requestId: ControlRequestId;
      readonly keyId: string;
    });

interface ResponseFields {
  readonly v: 1;
  readonly projectId: ProjectId;
  readonly requestId: ControlRequestId;
  readonly eventId: string;
}
export type CompletionResponse = ResponseFields & {
  readonly type: "control_request_completed";
  readonly outcome: CancellationOutcome;
};
export type RefusalResponse = ResponseFields & {
  readonly type: "control_request_refused";
  readonly outcome: { readonly code: "nonce_reused" };
};

function response(
  projectId: ProjectId,
  requestId: ControlRequestId,
  event: CancellationCompleted,
): CompletionResponse {
  return {
    v: event.payload.v,
    projectId,
    requestId,
    type: event.type,
    eventId: event.id,
    outcome: event.payload.outcome,
  };
}

function matches(record: Acceptance, query: OriginalCancellation): boolean {
  const { op, target, requestId } = record.event.payload;
  return query.op === op && query.target === target && query.requestId === requestId;
}

type Progress =
  | { readonly kind: "accepted" }
  | { readonly kind: "canceled"; readonly effect: Success }
  | { readonly kind: "completed"; readonly response: CompletionResponse }
  | { readonly kind: "refused"; readonly response: RefusalResponse }
  | { readonly kind: "unavailable" };

/** Internal recovery only. The queue supplies the exact submission binding and owns delivery status. */
export function inspectCancellationClaim(
  claim: CancellationClaim,
  snapshot: CancellationSnapshot,
): Progress {
  try {
    const history = readEvidence(claim, snapshot);
    const { requestId, keyId } = claim;
    const { projectId } = history;
    if (claim.kind === "replay") {
      const refusal = history.refused.get(claim.refusalId);
      if (!refusal || refusal.payload.requestId !== requestId || refusal.payload.keyId !== keyId)
        return { kind: "unavailable" };
      return {
        kind: "refused",
        response: {
          v: 1,
          projectId,
          requestId,
          type: refusal.type,
          eventId: refusal.id,
          outcome: { code: refusal.payload.reason },
        },
      };
    }
    if (claim.kind !== "original") return { kind: "unavailable" };
    const item = history.accepted.get(claim.acceptanceId);
    if (!item || !matches(item, claim) || item.event.payload.keyId !== keyId)
      return { kind: "unavailable" };
    if (item.completion)
      return { kind: "completed", response: response(projectId, requestId, item.completion) };
    if (item.effect) return { kind: "canceled", effect: item.effect };
    return { kind: "accepted" };
  } catch {
    return { kind: "unavailable" };
  }
}

export interface CancellationHistoryReader {
  canReadHistory(projectId: ProjectId): boolean | Promise<boolean>;
  confirmed(scope: Scope): CancellationSnapshot | Promise<CancellationSnapshot>;
}

type Lookup =
  | { readonly kind: "denied" | "unavailable" }
  | { readonly kind: "found"; readonly response: CompletionResponse };

/** History reads after collection never use the original response, a nonce, or a key as authority. */
export async function lookupCancellation(
  query: OriginalCancellation,
  reader: CancellationHistoryReader,
): Promise<Lookup> {
  let projectId: ProjectId;
  try {
    projectId = query.projectId;
    if (
      typeof projectId !== "string" ||
      !parseProjectId(projectId).ok ||
      (await reader.canReadHistory(projectId)) !== true
    )
      return { kind: "denied" };
  } catch {
    return { kind: "denied" };
  }
  try {
    const { op, requestId, target, storeSetId } = query;
    if (
      op !== "work.cancel" ||
      !entity("controlRequest", requestId) ||
      !entity("work", target) ||
      typeof storeSetId !== "string" ||
      !storeSetId
    )
      return { kind: "unavailable" };
    const scope = Object.freeze({ projectId, storeSetId });
    const history = readEvidence(scope, await reader.confirmed(scope));
    const original: OriginalCancellation = { ...scope, op, target, requestId };
    let found: Acceptance | undefined;
    for (const item of history.accepted.values()) {
      if (!matches(item, original)) continue;
      if (found) return { kind: "unavailable" };
      found = item;
    }
    return found?.completion
      ? { kind: "found", response: response(projectId, requestId, found.completion) }
      : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}
