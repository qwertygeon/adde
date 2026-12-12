import { isUtf8 } from "node:buffer";
import { types } from "node:util";
import {
  canonicalJson,
  parseEntityId,
  parseProjectId,
  type ControlRequestId,
  type ProjectId,
} from "../domain/index.js";
import { parseSubmissionJson } from "../strict-json.js";
import { CONTROL_OPERATIONS, type ControlOperation } from "./operations.js";

export const CONTROL_REQUEST_BYTES = 16 * 1024;
export const MAX_CONTROL_REQUEST_BYTES = 64 * 1024;

const opaque = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const nonce = /^[A-Za-z0-9_-]{16,128}$/;
const macHex = /^[0-9a-f]{64}$/;
const allowedKeys = new Set([
  "v",
  "id",
  "op",
  "projectId",
  "target",
  "requestedAt",
  "nonce",
  "auth",
]);
const authKeys = new Set(["keyId", "mac"]);
type Fields = Record<string, unknown>;

export function isControlKeyId(value: unknown): value is string {
  return typeof value === "string" && opaque.test(value);
}

export function isControlNonce(value: unknown): value is string {
  return typeof value === "string" && nonce.test(value);
}

function object(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTarget(operation: ControlOperation, value: unknown): boolean {
  if (operation.target === "project") return value === undefined;
  if (typeof value !== "string") return false;
  switch (operation.target) {
    case "workId":
      return parseEntityId("work", value).ok;
    case "taskId":
      return parseEntityId("task", value).ok;
    case "definitionId":
      return parseEntityId("workDefinition", value).ok;
    case "runtimeInstance":
      return opaque.test(value);
    case "keyId":
      return isControlKeyId(value);
    case "holderLabel":
      return (
        value.trim().length > 0 &&
        Buffer.byteLength(value, "utf8") <= 256 &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
      );
  }
}

export interface ControlIdentity {
  readonly requestId?: ControlRequestId;
  readonly keyId?: string;
}

export type InputFailure =
  | "invalid_input"
  | "too_large"
  | "duplicate_json_key"
  | "invalid_request_id"
  | "invalid_project"
  | "unsupported_version"
  | "unregistered_operation"
  | "invalid_target"
  | "invalid_nonce"
  | "invalid_time"
  | "missing_auth"
  | "invalid_auth";

function invalid(reason: InputFailure, identity: ControlIdentity = {}, enable = false) {
  return { kind: "invalid", reason, identity, enable } as const;
}

/** Decode only the envelope. Transport metadata (including the requester PID) stays outside it. */
export function decodeControlEnvelope(
  bytes: Uint8Array,
  projectId: ProjectId,
  maxBytes: number,
  held: boolean,
) {
  if (!types.isUint8Array(bytes) || types.isSharedArrayBuffer(bytes.buffer))
    return invalid("invalid_input");
  if (bytes.byteLength > maxBytes) return invalid("too_large");
  // Malformed bytes are an input verdict. A decoder failure on valid bytes
  // belongs to the host and must leave this submission pending.
  if (!isUtf8(bytes)) return invalid("invalid_input");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = parseSubmissionJson(text);
  if (!parsed || !object(parsed.input)) return invalid("invalid_input");
  const { input, rootIntegers, duplicates } = parsed;
  // Only explicit JSON fields belong to a request.
  Object.setPrototypeOf(input, null);
  const enable = !duplicates.root.has("op") && input.op === "workflow.enable";
  if (held && !enable) return invalid("invalid_input");
  const requestId =
    !duplicates.root.has("id") &&
    typeof input.id === "string" &&
    parseEntityId("controlRequest", input.id);
  const auth = object(input.auth) ? input.auth : undefined;
  if (auth) Object.setPrototypeOf(auth, null);
  const keyId =
    !duplicates.root.has("auth") &&
    !duplicates.members.get("auth")?.has("keyId") &&
    isControlKeyId(auth?.keyId)
      ? auth.keyId
      : undefined;
  const identity: ControlIdentity = {
    ...(requestId && requestId.ok ? { requestId: requestId.value } : {}),
    ...(keyId === undefined ? {} : { keyId }),
  };
  const fail = (reason: InputFailure) => invalid(reason, identity, enable);
  if (duplicates.all.size) return fail("duplicate_json_key");
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) return fail("invalid_input");
  if (!requestId || !requestId.ok) return fail("invalid_request_id");
  if (
    typeof input.projectId !== "string" ||
    !parseProjectId(input.projectId).ok ||
    input.projectId !== projectId
  )
    return fail("invalid_project");
  if (input.v !== 1 || !rootIntegers.has("v")) return fail("unsupported_version");
  const operation = CONTROL_OPERATIONS.find((item) => item.v === input.v && item.op === input.op);
  if (!operation) return fail("unregistered_operation");
  if (!validTarget(operation, input.target)) return fail("invalid_target");
  if (!isControlNonce(input.nonce)) return fail("invalid_nonce");
  if (typeof input.requestedAt !== "string") return fail("invalid_time");
  if (input.auth === undefined) return fail("missing_auth");
  if (
    !auth ||
    !keyId ||
    typeof auth.mac !== "string" ||
    !macHex.test(auth.mac) ||
    Object.keys(auth).some((key) => !authKeys.has(key))
  )
    return fail("invalid_auth");

  // Derive both the authenticated bytes and the candidate from these exact values.
  const fields = {
    v: operation.v,
    id: requestId.value,
    op: operation.op,
    projectId,
    ...(typeof input.target === "string" ? { target: input.target } : {}),
    requestedAt: input.requestedAt,
    nonce: input.nonce,
  };
  const encoded = canonicalJson(fields);
  if (!encoded.ok) return fail("invalid_input");
  return {
    kind: "decoded",
    fields,
    operation,
    keyId,
    encoded: encoded.value,
    mac: auth.mac,
    identity,
    enable,
  } as const;
}
