import { types } from "node:util";
import {
  parseProjectId,
  type ControlRequestId,
  type EventId,
  type ProjectId,
  type WorkId,
} from "../domain/index.js";
import type {
  CancellationCompleted,
  CancellationOutcome,
  ControlRefused,
} from "./cancellation-codec.js";
import type { Acceptance, Success, CancellationRecords } from "./cancellation-fold.js";
import { entity } from "./event-fields.js";
import { fail, InitializationError } from "./store-files.js";
import { verifyAnchor } from "./store-initialization.js";
import { readHistory } from "./work-history.js";
import { verifyBoundary, type HistoryBoundary, type WorkBoundary } from "./work-intent.js";

type Scope = Pick<WorkBoundary, "projectId" | "storeSetId">;

/** Only the storage layer supplies this snapshot, including the independently read queue boundary. */
export interface CancellationSnapshot {
  readonly boundary: HistoryBoundary | WorkBoundary;
  readonly identity: string;
  readonly prefix: Buffer;
}

type Evidence = Scope & CancellationRecords;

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
  const history = readHistory(
    prefix,
    projectId,
    storeSetId,
    boundary.queueFormat ?? "with_cancellations",
  );
  verifyBoundary(boundary, history);
  return { projectId, storeSetId, ...history.cancellations };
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
export type RefusalResponse = Omit<ResponseFields, "requestId"> & {
  readonly requestId?: ControlRequestId;
  readonly type: "control_request_refused";
  readonly outcome: { readonly code: ControlRefused["payload"]["reason"] };
};

export function refusalResponse(projectId: ProjectId, event: ControlRefused): RefusalResponse {
  return {
    v: 1,
    projectId,
    ...(event.payload.requestId && { requestId: event.payload.requestId }),
    type: event.type,
    eventId: event.id,
    outcome: { code: event.payload.reason },
  };
}

export function completionResponse(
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
      if (
        !refusal ||
        refusal.payload.reason !== "nonce_reused" ||
        refusal.payload.requestId !== requestId ||
        refusal.payload.keyId !== keyId
      )
        return { kind: "unavailable" };
      return {
        kind: "refused",
        response: refusalResponse(projectId, refusal),
      };
    }
    if (claim.kind !== "original") return { kind: "unavailable" };
    const item = history.accepted.get(claim.acceptanceId);
    if (!item || !matches(item, claim) || item.event.payload.keyId !== keyId)
      return { kind: "unavailable" };
    if (item.completion)
      return {
        kind: "completed",
        response: completionResponse(projectId, requestId, item.completion),
      };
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
  | { readonly kind: "busy"; readonly retryable: true }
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
      ? { kind: "found", response: completionResponse(projectId, requestId, found.completion) }
      : { kind: "unavailable" };
  } catch (cause) {
    if (cause instanceof InitializationError && cause.code === "writer_busy")
      return { kind: "busy", retryable: true };
    return { kind: "unavailable" };
  }
}
