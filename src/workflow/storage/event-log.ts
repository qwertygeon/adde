import { types } from "node:util";
import {
  err,
  ok,
  parseProjectId,
  type CommitId,
  type ProjectId,
  type Result,
} from "../domain/index.js";
import { boundedEventJson, type BoundedEventJsonError } from "./bounded-event-json.js";
import { isCancellationType } from "./cancellation-codec.js";
import {
  decodeStoredEvent,
  encodeStoredEvent,
  validateEvent,
  type EventCodecError,
  type EventReadMode,
  type StoredWorkflowEvent,
} from "./event-codec.js";

export type EventLogError =
  | EventCodecError
  | BoundedEventJsonError
  | "invalid_project_id"
  | "invalid_utf8"
  | "invalid_commit_order"
  | "invalid_write_limits"
  | "misplaced_store_initialization"
  | "duplicate_event_id"
  | "repeated_commit_id"
  | "incomplete_commit";

export interface EventWriteLimits {
  readonly maxLineBytes: number;
  readonly maxCommitBytes: number;
  readonly maxDepth: number;
}

function validLimit(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function readWriteLimits(input: EventWriteLimits): EventWriteLimits | undefined {
  if (input === null || typeof input !== "object" || types.isProxy(input)) return;
  function value(key: keyof EventWriteLimits): unknown {
    return Object.getOwnPropertyDescriptor(input, key)?.value;
  }
  const maxLineBytes = value("maxLineBytes");
  const maxCommitBytes = value("maxCommitBytes");
  const maxDepth = value("maxDepth");
  if (validLimit(maxLineBytes, 1) && validLimit(maxCommitBytes, 1) && validLimit(maxDepth, 0)) {
    return { maxLineBytes, maxCommitBytes, maxDepth };
  }
}

export interface VerifiedEventCommit {
  readonly id: CommitId;
  readonly events: readonly StoredWorkflowEvent[];
  readonly start: number;
  readonly end: number;
}

export interface EventLogScan {
  readonly commits: readonly VerifiedEventCommit[];
  /** Exclusive byte end of the last structurally complete commit in this segment. */
  readonly verifiedEnd: number;
  readonly interruptedLine: { readonly offset: number; readonly bytes: Buffer } | null;
  readonly issue: { readonly code: EventLogError; readonly offset: number } | null;
}

function checkMember(
  event: StoredWorkflowEvent,
  pending: readonly StoredWorkflowEvent[],
  seenEvents: Set<string>,
): EventLogError | undefined {
  const first = pending[0];
  if (
    event.commit.index !== pending.length + 1 ||
    (first && (event.commit.id !== first.commit.id || event.commit.count !== first.commit.count))
  ) {
    return "invalid_commit_order";
  }
  if (seenEvents.has(event.id)) return "duplicate_event_id";
  seenEvents.add(event.id);
  return undefined;
}

/** Scan a project segment without folding or repairing it. Positions are UTF-8 bytes. */
export function scanEventLog(
  bytes: Uint8Array,
  expectedProjectId: ProjectId,
  mode: EventReadMode = "ordinary",
): EventLogScan {
  const commits: VerifiedEventCommit[] = [];
  const seenCommits = new Set<CommitId>();
  const seenEvents = new Set<string>();
  // Keep a BOM visible to the JSON parser rather than silently removing bytes from a line.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let verifiedEnd = 0;
  let offset = 0;
  let pending: StoredWorkflowEvent[] = [];
  function stop(code: EventLogError): EventLogScan {
    return { commits, verifiedEnd, interruptedLine: null, issue: { code, offset } };
  }
  if (typeof expectedProjectId !== "string" || !parseProjectId(expectedProjectId).ok) {
    return stop("invalid_project_id");
  }

  while (offset < bytes.length) {
    const newline = bytes.indexOf(0x0a, offset);
    if (newline === -1) break;
    let line: string;
    try {
      line = decoder.decode(bytes.subarray(offset, newline));
    } catch {
      return stop("invalid_utf8");
    }
    const decoded = decodeStoredEvent(line, expectedProjectId, mode);
    if (!decoded.ok) return stop(decoded.error);
    const event = decoded.value;
    if (event.type === "store_set_initialized" && offset !== 0) {
      return stop("misplaced_store_initialization");
    }
    if (seenCommits.has(event.commit.id)) return stop("repeated_commit_id");
    const issue = checkMember(event, pending, seenEvents);
    if (issue) return stop(issue);

    pending.push(event);
    offset = newline + 1;
    if (pending.length === event.commit.count) {
      commits.push({ id: event.commit.id, events: pending, start: verifiedEnd, end: offset });
      verifiedEnd = offset;
      seenCommits.add(event.commit.id);
      pending = [];
    }
  }

  return {
    commits,
    verifiedEnd,
    interruptedLine:
      offset < bytes.length ? { offset, bytes: Buffer.from(bytes.subarray(offset)) } : null,
    issue: pending.length === 0 ? null : { code: "incomplete_commit", offset: verifiedEnd },
  };
}

/** Prepare LF-terminated bytes for one ordinary or store initialization commit. */
export function prepareEventCommit(
  events: readonly unknown[],
  expectedProjectId: ProjectId,
  limits?: EventWriteLimits,
): Result<{ readonly id: CommitId; readonly bytes: Buffer }, EventLogError> {
  if (typeof expectedProjectId !== "string" || !parseProjectId(expectedProjectId).ok) {
    return err("invalid_project_id");
  }
  if (types.isProxy(events) || !Array.isArray(events)) return err("invalid_commit_order");
  const writeLimits = limits === undefined ? undefined : readWriteLimits(limits);
  if (limits !== undefined && writeLimits === undefined) return err("invalid_write_limits");

  const pending: StoredWorkflowEvent[] = [];
  const lines: string[] = [];
  const seenEvents = new Set<string>();
  let usedBytes = 0;
  for (let index = 0; index < events.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(events, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return err("invalid_commit_order");
    const encoded = encodeStoredEvent(
      descriptor.value,
      expectedProjectId,
      writeLimits && {
        maxLineBytes: writeLimits.maxLineBytes,
        maxDepth: writeLimits.maxDepth,
        remainingCommitBytes: writeLimits.maxCommitBytes - usedBytes,
      },
    );
    if (!encoded.ok) return encoded;
    const { event, line, byteLength } = encoded.value;
    const issue = checkMember(event, pending, seenEvents);
    if (issue) return err(issue);
    pending.push(event);
    lines.push(line);
    usedBytes += byteLength;
  }

  const first = pending[0];
  if (!first || pending.length !== first.commit.count) return err("incomplete_commit");
  return ok({ id: first.commit.id, bytes: Buffer.from(lines.join("\n") + "\n", "utf8") });
}

export interface CancellationWriteLimits extends EventWriteLimits {
  readonly maxRefusalBytes: number;
}

/** A separate entry point keeps general Work writes on their original event set. */
export function prepareCancellationCommit(
  input: unknown,
  expectedProjectId: ProjectId,
  limits: CancellationWriteLimits,
  queueFormat?: 3 | 4,
): Result<{ readonly id: CommitId; readonly bytes: Buffer }, EventLogError> {
  if (typeof expectedProjectId !== "string" || !parseProjectId(expectedProjectId).ok)
    return err("invalid_project_id");
  const write = readWriteLimits(limits);
  if (!write) return err("invalid_write_limits");
  const maxRefusalBytes: unknown = Object.getOwnPropertyDescriptor(
    limits,
    "maxRefusalBytes",
  )?.value;
  if (!validLimit(maxRefusalBytes, 1)) return err("invalid_write_limits");
  const event = validateEvent(
    input,
    expectedProjectId,
    queueFormat === 4 ? "with_refusals" : "with_cancellations",
  );
  if (!event.ok) return event;
  const value = event.value;
  if (!isCancellationType(value.type)) return err("unsupported_event_type");
  const refused =
    value.type === "control_request_refused" ||
    (value.type === "control_request_completed" && value.payload.outcome.kind === "rejected");
  const refusalLimit = refused && maxRefusalBytes < write.maxLineBytes;
  const encoded = boundedEventJson(value, {
    maxLineBytes: refusalLimit ? maxRefusalBytes : write.maxLineBytes,
    remainingCommitBytes: write.maxCommitBytes,
    maxDepth: write.maxDepth,
  });
  if (!encoded.ok && refusalLimit && encoded.error === "event_bytes_exceeded")
    return err("refusal_bytes_exceeded");
  if (!encoded.ok) return encoded;
  return ok({ id: value.commit.id, bytes: Buffer.from(encoded.value.line + "\n", "utf8") });
}
