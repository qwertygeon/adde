import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
import {
  parseProjectId,
  parseUtcInstant,
  type ProjectId,
  type UtcInstant,
  type ControlRequestId,
} from "../domain/index.js";
import {
  CONTROL_REQUEST_BYTES,
  MAX_CONTROL_REQUEST_BYTES,
  decodeControlEnvelope,
  isControlKeyId,
  type ControlIdentity,
  type InputFailure,
} from "./envelope.js";
import type { ControlOperation } from "./operations.js";

export const CONTROL_SKEW_MS = 30_000;
export const MAX_CONTROL_SKEW_MS = 300_000;

/** Inclusive last replay instant, also used when recovering a persisted acceptance. */
export function retainNonceThrough(nowMs: number, requestedMs: number, skewMs: number): number {
  return Math.max(nowMs + skewMs, requestedMs + MAX_CONTROL_SKEW_MS);
}

export type StoredCapability =
  | { readonly status: "unknown" | "revoked" | "unavailable" | "prior" }
  | {
      readonly status: "active";
      readonly projectId: ProjectId;
      readonly keyId: string;
      readonly algorithm: "HMAC-SHA-256";
      readonly keyVersion: 1;
      /** Issuance record for the latest restore, never inferred from wall time. */
      readonly restoreKeyId: string | null;
      readonly secret: Uint8Array;
    };

export interface RestoreBoundary {
  readonly projectId: ProjectId;
  readonly detectedAt: UtcInstant;
  readonly freshKeyId: string;
  readonly phase: "recovering" | "completed";
}

/** All reads are scoped to one project and one store set. No cached revocations. */
export interface ControlReader {
  capability(projectId: ProjectId, keyId: string): StoredCapability;
  nonceUsed(projectId: ProjectId, keyId: string, nonce: string): boolean;
  /** Query revocation records, including old keys with missing secret files. */
  earlierKeysRevoked(boundary: RestoreBoundary): boolean;
}

export interface Verification {
  readonly projectId: ProjectId;
  readonly mode: "ordinary" | "held";
  readonly now: UtcInstant;
  readonly restore: RestoreBoundary | null;
  readonly maxRequestBytes?: number;
  readonly skewMs?: number;
}

export type VerificationFailure =
  | InputFailure
  | "invalid_context"
  | "unknown_key"
  | "revoked_key"
  | "bad_mac"
  | "unavailable"
  | "clock_skew"
  | "predates_restore"
  | "restore_key_required"
  | "restore_key_in_use"
  | "prior_keys_active"
  | "nonce_reused";

interface CheckedFields {
  readonly v: 1;
  readonly id: ControlRequestId;
  readonly projectId: ProjectId;
  readonly target?: string;
  readonly requestedAt: UtcInstant;
  readonly keyId: string;
  readonly nonce: string;
  readonly retainNonceThroughMs: number;
}
type OpName<D extends boolean> = Extract<ControlOperation, { destructive: D }>["op"];

/** No variant grants permission to execute. Only the transaction may claim a request. */
export type ControlCheck =
  | (ControlIdentity & { readonly kind: "refused"; readonly reason: VerificationFailure })
  | (ControlIdentity & {
      readonly kind: "held";
      readonly reason:
        VerificationFailure | "project_held" | "store_unavailable" | "store_set_diverged";
    })
  | {
      readonly kind: "claim_candidate";
      readonly request: CheckedFields & { readonly op: OpName<false> };
    }
  | {
      readonly kind: "human_decision_required";
      readonly request: CheckedFields & { readonly op: OpName<true> };
    }
  | {
      readonly kind: "resume_candidate";
      readonly request: CheckedFields & { readonly op: "workflow.enable" };
    };

function instant(value: unknown): value is UtcInstant {
  if (typeof value !== "string") return false;
  const parsed = parseUtcInstant(value);
  return parsed.ok && value === parsed.value;
}

function policy(input: Omit<Verification, "restore">, mode: Verification["mode"]) {
  const {
    projectId,
    now,
    skewMs = CONTROL_SKEW_MS,
    maxRequestBytes = CONTROL_REQUEST_BYTES,
  } = input;
  if (
    (mode !== "ordinary" && mode !== "held") ||
    typeof projectId !== "string" ||
    !parseProjectId(projectId).ok ||
    !instant(now) ||
    !Number.isSafeInteger(skewMs) ||
    skewMs < 0 ||
    skewMs > MAX_CONTROL_SKEW_MS ||
    !Number.isSafeInteger(maxRequestBytes) ||
    maxRequestBytes < 1 ||
    maxRequestBytes > MAX_CONTROL_REQUEST_BYTES
  )
    return undefined;
  return { projectId, nowMs: Date.parse(now), skewMs, maxRequestBytes };
}

/** Used only when the daemon has observed more than the absolute transport limit. */
export function oversizedControlRequest(input: Omit<RequestContext, "mode">) {
  return {
    kind: "refused",
    reason: policy({ ...input, mode: "ordinary" }, "ordinary") ? "too_large" : "invalid_context",
  } as const;
}

function restoreFor(projectId: ProjectId, restore: RestoreBoundary | null) {
  const boundary = restore === null ? null : Object.freeze({ ...restore });
  if (
    boundary !== null &&
    (boundary.projectId !== projectId ||
      !isControlKeyId(boundary.freshKeyId) ||
      !instant(boundary.detectedAt) ||
      (boundary.phase !== "recovering" && boundary.phase !== "completed"))
  )
    return undefined;
  return boundary;
}

function checkMac(
  reader: ControlReader,
  project: ProjectId,
  keyId: string,
  restore: RestoreBoundary | null,
  encoded: string,
  mac: string,
): VerificationFailure | undefined {
  const key = reader.capability(project, keyId);
  const { status } = key;
  if (status === "unknown") return "unknown_key";
  if (status === "revoked") return "revoked_key";
  if (status === "prior") return "restore_key_required";
  if (status !== "active") return "unavailable";
  const { projectId, keyId: storedId, algorithm, keyVersion, secret } = key;
  if (
    projectId !== project ||
    storedId !== keyId ||
    algorithm !== "HMAC-SHA-256" ||
    keyVersion !== 1 ||
    !types.isUint8Array(secret) ||
    secret.byteLength !== 32 ||
    types.isSharedArrayBuffer(secret.buffer)
  )
    return "unavailable";
  // A previously accepted, future-dated request may outlive a lost nonce row.
  if (key.restoreKeyId !== (restore?.freshKeyId ?? null)) return "restore_key_required";
  // Local calculation failures leave the submission pending. A reader exception
  // still propagates to the caller that owns the store and its recovery.
  try {
    const expected = createHmac("sha256", secret).update(encoded, "utf8").digest();
    return timingSafeEqual(expected, Buffer.from(mac, "hex")) ? undefined : "bad_mac";
  } catch {
    return "unavailable";
  }
}

/** Only the transactional writer may retain the checked fields for a replay intent. */
export type VerifiedReplay = CheckedFields & { readonly op: ControlOperation["op"] };
type ObserveReplay = (request: VerifiedReplay) => void;

interface PreparedControlRequest {
  readonly kind: "prepared";
  readonly projectId: ProjectId;
  readonly identity: ControlIdentity;
  verify(
    boundary: RestoreBoundary | null,
    reader: ControlReader,
    onReplay?: ObserveReplay,
  ): ControlCheck;
}

type RequestContext = Omit<Verification, "restore">;

interface SuppliedReader {
  readonly context: Verification;
  readonly reader: ControlReader;
}
function inspectRequest(
  bytes: Uint8Array,
  input: Verification,
  supplied: SuppliedReader,
): ControlCheck;
function inspectRequest(
  bytes: Uint8Array,
  input: RequestContext,
): PreparedControlRequest | ControlCheck;
function inspectRequest(
  bytes: Uint8Array,
  input: RequestContext,
  supplied?: SuppliedReader,
): PreparedControlRequest | ControlCheck {
  let held = true;
  let identity: ControlIdentity = {};
  const fail = (reason: VerificationFailure): ControlCheck =>
    Object.freeze(
      held
        ? { kind: "held" as const, reason, ...identity }
        : { kind: "refused" as const, reason, ...identity },
    );
  try {
    const mode = input.mode;
    held = mode !== "ordinary";
    const config = policy(input, mode);
    if (!config) return fail("invalid_context");
    const { projectId, nowMs, skewMs, maxRequestBytes } = config;
    // The direct API already has a trusted context. Validate it before disclosing any identity.
    const existing = supplied ? restoreFor(projectId, supplied.context.restore) : null;
    if (existing === undefined) return fail("invalid_context");
    const decoded = decodeControlEnvelope(bytes, projectId, maxRequestBytes, held);
    if (held && !decoded.enable) return Object.freeze({ kind: "held", reason: "project_held" });
    identity = decoded.identity;
    if (decoded.kind === "invalid") return fail(decoded.reason);
    const { fields, operation, keyId, encoded, mac } = decoded;
    const requested = parseUtcInstant(fields.requestedAt);
    if (!requested.ok) return fail("invalid_time");
    const requestedAt = requested.value;
    const at = Date.parse(requestedAt);
    function verify(
      restore: RestoreBoundary | null,
      reader: ControlReader,
      onReplay?: ObserveReplay,
    ): ControlCheck {
      if (restore && at < Date.parse(restore.detectedAt)) return fail("predates_restore");
      const error = checkMac(reader, projectId, keyId, restore, encoded, mac);
      if (error) return fail(error);
      if (Math.abs(nowMs - at) > skewMs) return fail("clock_skew");
      if (restore?.phase === "recovering") {
        if (operation.op === "key.revoke" && keyId !== restore.freshKeyId)
          return fail("restore_key_required");
        if (operation.op === "key.revoke" && fields.target === restore.freshKeyId)
          return fail("restore_key_in_use");
        if (operation.op === "workflow.enable" && reader.earlierKeysRevoked(restore) !== true)
          return fail("prior_keys_active");
      }
      const used = reader.nonceUsed(projectId, keyId, fields.nonce);
      const checked = {
        ...fields,
        requestedAt,
        keyId,
        // Cover both a full window from consumption and the latest possible replay.
        retainNonceThroughMs: retainNonceThrough(nowMs, at, skewMs),
      };
      if (used !== false) {
        if (used !== true) return fail("unavailable");
        if (!held) onReplay?.(Object.freeze({ ...checked, op: operation.op }));
        return fail("nonce_reused");
      }
      if (held) {
        if (operation.op !== "workflow.enable") return fail("invalid_context");
        return Object.freeze({
          kind: "resume_candidate",
          request: Object.freeze({ ...checked, op: operation.op }),
        });
      }
      if (operation.destructive) {
        return Object.freeze({
          kind: "human_decision_required",
          request: Object.freeze({ ...checked, op: operation.op }),
        });
      }
      return Object.freeze({
        kind: "claim_candidate",
        request: Object.freeze({ ...checked, op: operation.op }),
      });
    }
    if (supplied) return verify(existing, supplied.reader);
    return Object.freeze({
      kind: "prepared",
      projectId,
      identity: Object.freeze(identity),
      verify(boundary: RestoreBoundary | null, reader: ControlReader, onReplay?: ObserveReplay) {
        const restore = restoreFor(projectId, boundary);
        return restore === undefined ? fail("invalid_context") : verify(restore, reader, onReplay);
      },
    });
  } catch {
    return fail("unavailable");
  }
}

/** Parse once before opening storage. A held non-enable never needs a queue. */
export function prepareControlRequest(bytes: Uint8Array, input: RequestContext) {
  return inspectRequest(bytes, input);
}

/**
 * Ordinary calls run under the writer lock before the acceptance intent.
 * A held enable is read-only and precedes any recovery. Recheck under the lock
 * before ending a hold. The final queue insert still enforces nonce uniqueness.
 */
export function verifyControlRequest(
  bytes: Uint8Array,
  input: Verification,
  reader: ControlReader,
): ControlCheck {
  return inspectRequest(bytes, input, { context: input, reader });
}
