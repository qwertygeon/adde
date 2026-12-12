import { isControlKeyId, type ControlIdentity, type InputFailure } from "../control/envelope.js";
import type { VerificationFailure } from "../control/verify.js";
import { entity, record } from "./event-fields.js";

// A missing or mismatched local store is a hold, never evidence against a sender.
// New verifier failures must opt in to persistence and define their identity requirements.
type Reason = InputFailure | "unknown_key" | "revoked_key" | "bad_mac" | "clock_skew";
const identities = {
  invalid_input: "optional",
  duplicate_json_key: "optional",
  too_large: "none",
  invalid_request_id: "no_request",
  missing_auth: "request_only",
  invalid_auth: "request",
  invalid_project: "request",
  unsupported_version: "request",
  unregistered_operation: "request",
  invalid_target: "request",
  invalid_nonce: "request",
  invalid_time: "request",
  unknown_key: "both",
  revoked_key: "both",
  bad_mac: "both",
  clock_skew: "both",
} as const satisfies Record<Extract<VerificationFailure, Reason>, string>;

export interface IngressRefusal extends ControlIdentity {
  readonly reason: Reason;
}

export function isIngressFailure(reason: unknown): reason is Reason {
  return typeof reason === "string" && Object.hasOwn(identities, reason);
}

/** Read the same closed shape on the first write and during recovery. */
export function ingressRefusal(raw: unknown): IngressRefusal | undefined {
  const obj = record(raw, ["requestId", "keyId", "reason"]);
  const reason = obj?.["reason"];
  if (!obj || !isIngressFailure(reason)) return;
  const requestId = entity("controlRequest", obj["requestId"]);
  const keyId = obj["keyId"];
  if (("requestId" in obj && !requestId) || (keyId !== undefined && !isControlKeyId(keyId))) return;
  const required = identities[reason];
  if (
    (required === "none" && (requestId || keyId)) ||
    (required === "no_request" && requestId) ||
    (required === "request_only" && (!requestId || keyId)) ||
    (required === "request" && !requestId) ||
    (required === "both" && (!requestId || !keyId))
  )
    return;
  return { reason, ...(requestId && { requestId }), ...(keyId && { keyId }) };
}
