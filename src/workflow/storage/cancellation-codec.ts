import { isControlKeyId } from "../control/envelope.js";
import {
  err,
  ok,
  type CommitId,
  type ControlRequestId,
  type EventId,
  type Result,
  type WorkId,
  type WorkflowEventEnvelope,
} from "../domain/index.js";
import type { IntegerTokens } from "../strict-json.js";
import { ingressRefusal, type IngressRefusal } from "./control-refusal.js";
import { entity, exactInteger, record } from "./event-fields.js";
import type { EventCodecError } from "./event-codec.js";

export type CancellationOutcome =
  | {
      readonly kind: "succeeded";
      readonly state: "CANCELED";
      readonly revision: number;
      readonly commitId: CommitId;
    }
  | {
      readonly kind: "rejected";
      readonly code: "revision_mismatch";
      readonly expectedRevision: number;
      readonly observedRevision: number;
    }
  | { readonly kind: "rejected"; readonly code: "terminal_subject" }
  | { readonly kind: "rejected"; readonly code: "invalid_input" }
  | {
      readonly kind: "failed";
      readonly code: "commit_id_allocation_failed";
      readonly stage: "before_work_commit";
    };

type Common = Omit<WorkflowEventEnvelope, "type" | "workId" | "taskId" | "payload">;
type Entry<T extends string, P> = Common & {
  readonly type: T;
  readonly actorSource: "unknown";
  readonly payload: P;
};
type Control<T extends string, P> = Entry<T, P> & { readonly workId?: never };
interface RequestKey {
  readonly requestId: ControlRequestId;
  readonly keyId: string;
}
export type CancellationAccepted = Control<
  "control_request_accepted",
  RequestKey & {
    readonly op: "work.cancel";
    readonly target: WorkId;
  }
>;
export type CancellationEffect = Entry<
  "work_canceled",
  {
    readonly origin: {
      readonly kind: "control_request";
      readonly actorSource: "unknown";
      readonly controlRequestId: ControlRequestId;
      readonly keyId: string;
    };
  }
> & { readonly workId: WorkId; readonly causationId: EventId };
export type CancellationCompleted = Control<
  "control_request_completed",
  {
    readonly v: 1;
    readonly outcome: CancellationOutcome;
  }
> & { readonly causationId: EventId };
export type ReplayRefused = Control<
  "control_request_refused",
  RequestKey & { readonly reason: "nonce_reused" }
>;
export type IngressRefused = Control<"control_request_refused", IngressRefusal>;
export type ControlRefused = ReplayRefused | IngressRefused;

export function isIngressRefused(
  event: CancellationAccepted | ControlRefused,
): event is IngressRefused {
  return event.type === "control_request_refused" && event.payload.reason !== "nonce_reused";
}
export type CancellationEvent =
  CancellationAccepted | CancellationEffect | CancellationCompleted | ControlRefused;

export function isCancellationType(value: unknown): value is CancellationEvent["type"] {
  return (
    value === "control_request_accepted" ||
    value === "work_canceled" ||
    value === "control_request_completed" ||
    value === "control_request_refused"
  );
}

function outcomeFields(
  raw: unknown,
  tokens: IntegerTokens | undefined,
): CancellationOutcome | undefined {
  const obj = record(raw, [
    "kind",
    "state",
    "revision",
    "commitId",
    "code",
    "expectedRevision",
    "observedRevision",
    "stage",
  ]);
  if (!obj) return;
  const size = Object.keys(obj).length;
  const kind = obj["kind"];
  const code = obj["code"];
  if (kind === "succeeded" && size === 4 && obj["state"] === "CANCELED") {
    const commitId = entity("commit", obj["commitId"]);
    const revision = obj["revision"];
    if (commitId && exactInteger(raw, "revision", revision, tokens, 0))
      return { kind, state: "CANCELED", revision, commitId };
  }
  if (kind === "rejected") {
    if (size === 2 && (code === "terminal_subject" || code === "invalid_input"))
      return { kind, code };
    const expectedRevision = obj["expectedRevision"],
      observedRevision = obj["observedRevision"];
    if (
      size === 4 &&
      code === "revision_mismatch" &&
      exactInteger(raw, "expectedRevision", expectedRevision, tokens, 0) &&
      exactInteger(raw, "observedRevision", observedRevision, tokens, 0) &&
      expectedRevision !== observedRevision
    )
      return { kind, code, expectedRevision, observedRevision };
  }
  if (
    kind === "failed" &&
    size === 3 &&
    code === "commit_id_allocation_failed" &&
    obj["stage"] === "before_work_commit"
  )
    return { kind, code, stage: "before_work_commit" };
}

/** One registered operation, one event per commit, no actor inferred from key possession. */
export function cancellationFields(
  type: CancellationEvent["type"],
  common: Common,
  rawWork: unknown,
  payload: unknown,
  tokens?: IntegerTokens,
  queueFormat?: 3 | 4,
): Result<CancellationEvent, EventCodecError> {
  if (common.commit.count !== 1) return err("invalid_commit_position");
  if (
    common.actor !== undefined ||
    common.actorSource !== "unknown" ||
    (type !== "work_canceled" && rawWork !== undefined)
  )
    return err("invalid_envelope");
  const base = { ...common, actorSource: "unknown" as const };
  if (type === "control_request_accepted" || type === "control_request_refused") {
    if (common.causationId !== undefined) return err("invalid_envelope");
    const obj = record(
      payload,
      type === "control_request_accepted"
        ? ["requestId", "op", "target", "keyId"]
        : ["requestId", "reason", "keyId"],
    );
    const requestId = entity("controlRequest", obj?.["requestId"]);
    const keyId = obj?.["keyId"];
    if (queueFormat === 4 && type === "control_request_refused") {
      // Extend only the valid cases. Malformed and replay records keep the original checks below.
      const refusal = ingressRefusal(obj);
      if (refusal) {
        if (common.correlationId !== common.id) return err("invalid_envelope");
        return ok({ ...base, type, payload: refusal });
      }
    }
    if (!obj || !requestId || !isControlKeyId(keyId)) return err("invalid_payload");
    if (type === "control_request_refused") {
      if (common.correlationId !== common.id) return err("invalid_envelope");
      if (obj["reason"] !== "nonce_reused") return err("invalid_payload");
      return ok({ ...base, type, payload: { requestId, reason: "nonce_reused", keyId } });
    }
    const target = entity("work", obj["target"]);
    if (!target || obj["op"] !== "work.cancel") return err("invalid_payload");
    return ok({ ...base, type, payload: { requestId, op: "work.cancel", target, keyId } });
  }
  const causationId = entity("event", common.causationId);
  if (!causationId || common.id === causationId) return err("invalid_envelope");
  if (type === "work_canceled") {
    const workId = entity("work", rawWork);
    if (!workId) return err("invalid_envelope");
    const item = record(payload, ["origin"]);
    const origin = record(item?.["origin"], ["kind", "actorSource", "controlRequestId", "keyId"]);
    const controlRequestId = entity("controlRequest", origin?.["controlRequestId"]);
    const keyId = origin?.["keyId"];
    if (
      !controlRequestId ||
      !isControlKeyId(keyId) ||
      origin?.["kind"] !== "control_request" ||
      origin["actorSource"] !== "unknown"
    )
      return err("invalid_payload");
    return ok({
      ...base,
      type,
      workId,
      causationId,
      payload: {
        origin: { kind: "control_request", actorSource: "unknown", controlRequestId, keyId },
      },
    });
  }
  const obj = record(payload, ["v", "outcome"]);
  if (!obj || !exactInteger(payload, "v", obj["v"], tokens)) return err("invalid_payload");
  if (obj["v"] !== 1) return err("unsupported_version");
  const outcome = outcomeFields(obj["outcome"], tokens);
  if (!outcome) return err("invalid_payload");
  return ok({ ...base, type, causationId, payload: { v: 1, outcome } });
}
