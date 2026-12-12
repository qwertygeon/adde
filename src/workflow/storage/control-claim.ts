import { types } from "node:util";
import { MAX_CONTROL_REQUEST_BYTES } from "../control/envelope.js";
import {
  CONTROL_SKEW_MS,
  oversizedControlRequest,
  type ControlCheck,
  type VerificationFailure,
  type VerifiedReplay,
} from "../control/verify.js";
import {
  nextEntityId,
  ok,
  type IdGenerator,
  type UtcInstant,
  type EventId,
  type ControlRequestId,
  type Result,
} from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import type { CancellationAccepted, ControlRefused } from "./cancellation-codec.js";
import { isIngressFailure } from "./control-refusal.js";
import { verifyInClaim } from "./control-reader.js";
import {
  isDeliveryState,
  requireUnusedSubmission,
  validSubmissionId,
  type ClaimMutation,
} from "./control-receipts.js";
import { entity } from "./event-fields.js";
import { prepareCancellationCommit } from "./event-log.js";
import type { EventLogFileIo } from "./event-log-file.js";
import { fail, run, value } from "./store-files.js";
import { one, withinTransaction } from "./store-schema.js";
import { readQueueHistory } from "./work-history.js";
import { insertIntent, prepareClaimIntent, queueWrite, requireQueue } from "./work-intent.js";
import {
  withControlStore,
  type ControlStoreError,
  type WorkSession,
  type WorkStoreOptions,
} from "./work-store-session.js";

export interface ClaimSettings {
  readonly ids: IdGenerator;
  readonly clock: () => UtcInstant;
  readonly maxRefusalBytes: number;
  readonly skewMs?: number;
  readonly maxRequestBytes?: number;
}

export type ControlReceipt =
  | { readonly eventId: EventId; readonly requestId: ControlRequestId; readonly kind: "accepted" }
  | {
      readonly eventId: EventId;
      readonly requestId?: ControlRequestId;
      readonly kind: "refused";
      readonly reason: ControlRefused["payload"]["reason"];
    };

/** The daemon must keep this submission pending for the appropriate handler or refusal audit. */
interface Unclaimed {
  readonly kind: "unclaimed";
  readonly reason: VerificationFailure | "unsupported_operation" | "unsupported_target";
}
type ClaimResult = ControlReceipt | Unclaimed;
type Stored<T> = Promise<Result<T, ControlStoreError>>;

function receipt(event: CancellationAccepted | ControlRefused): ControlReceipt {
  const eventId = entity("event", event.id);
  if (!eventId) fail("invalid_work_state");
  if (event.type === "control_request_accepted")
    return { kind: "accepted", eventId, requestId: event.payload.requestId };
  const { reason, requestId } = event.payload;
  return { kind: "refused", eventId, reason, ...(requestId && { requestId }) };
}

function unclaimed(reason: Unclaimed["reason"]): Unclaimed {
  return { kind: "unclaimed", reason };
}

function classify(
  store: WorkSession,
  settings: ClaimSettings,
  submissionId: string,
  bytes: Uint8Array | null,
) {
  const { queue, base, history } = store;
  // Read the clock after acquiring the write transaction, including any lock wait.
  const now = settings.clock();
  const { skewMs = CONTROL_SKEW_MS, maxRequestBytes } = settings;
  const context = {
    projectId: base.projectId,
    storeSetId: base.storeSetId,
    now,
    skewMs,
    ...(maxRequestBytes !== undefined && { maxRequestBytes }),
  };
  const replay: { evidence?: VerifiedReplay } = {};
  const checked: ControlCheck =
    bytes === null
      ? oversizedControlRequest(context)
      : verifyInClaim(queue, store.paths, bytes, context, (request) => {
          replay.evidence = request;
        });
  function common() {
    return {
      schemaVersion: 1 as const,
      id: nextEntityId(settings.ids, "event"),
      occurredAt: now,
      projectId: base.projectId,
      actorSource: "unknown" as const,
      commit: { id: nextEntityId(settings.ids, "commit"), index: 1, count: 1 },
    };
  }
  if (checked.kind === "refused" && checked.reason !== "nonce_reused") {
    if (base.queueFormat !== 4 || !isIngressFailure(checked.reason))
      return unclaimed(checked.reason);
    const fields = common();
    const { requestId, keyId, reason } = checked;
    const event: ControlRefused = {
      ...fields,
      type: "control_request_refused",
      correlationId: fields.id,
      payload: { reason, ...(requestId && { requestId }), ...(keyId && { keyId }) },
    };
    return {
      kind: "record" as const,
      event,
      mutation: { submissionId },
      retainThroughMs: undefined,
    };
  }
  if (checked.kind === "human_decision_required") return unclaimed("unsupported_operation");
  const reused = checked.kind === "refused" && checked.reason === "nonce_reused";
  const request =
    checked.kind === "claim_candidate" ? checked.request : reused ? replay.evidence : undefined;
  if (!request) fail("invalid_work_state");
  if (request.op !== "work.cancel") return unclaimed("unsupported_operation");
  const target = entity("work", request.target);
  if (!target) return unclaimed("invalid_target");
  const work = history.works.get(target)?.aggregate.work;
  if (!work) return unclaimed("unsupported_target");
  const fields = common();
  const identity = { requestId: request.id, keyId: request.keyId };
  const event: CancellationAccepted | ControlRefused = reused
    ? {
        ...fields,
        type: "control_request_refused",
        correlationId: fields.id,
        payload: { ...identity, reason: "nonce_reused" },
      }
    : {
        ...fields,
        type: "control_request_accepted",
        correlationId: work.correlationId,
        payload: { ...identity, op: "work.cancel", target },
      };
  const mutation: ClaimMutation = {
    submissionId,
    target,
    nonce: request.nonce,
    requestedAt: request.requestedAt,
    skewMs,
  };
  return {
    kind: "record" as const,
    event,
    mutation,
    retainThroughMs: request.retainNonceThroughMs,
  };
}

function prepare(
  store: WorkSession,
  settings: ClaimSettings,
  submissionId: string,
  bytes: Uint8Array | null,
) {
  const { queue, base, prefix } = store;
  return queueWrite(queue, base, null, () => {
    requireUnusedSubmission(queue, submissionId);
    const result = classify(store, settings, submissionId, bytes);
    if (result.kind === "unclaimed") return result;
    const { event, mutation, retainThroughMs } = result;
    const prepared = value(
      prepareCancellationCommit(
        event,
        base.projectId,
        {
          ...store.options.writeLimits,
          maxRefusalBytes: settings.maxRefusalBytes,
        },
        base.queueFormat,
      ),
    );
    if (
      prepared.bytes.length > store.options.maxAppendBytes ||
      prepared.bytes.length > store.options.maxSegmentBytes - prefix.length
    )
      fail("append_limit");
    const next = readQueueHistory(Buffer.concat([prefix, prepared.bytes]), base);
    const intent = prepareClaimIntent(base, next, prepared.bytes, mutation);
    const { claim } = intent;
    if (
      !claim ||
      (claim.kind === "verified"
        ? claim.retainThroughMs !== retainThroughMs
        : retainThroughMs !== undefined)
    )
      fail("invalid_work_state");
    insertIntent(queue, intent);
    return { kind: "prepared" as const, intent, next, receipt: receipt(event) };
  });
}

/** Read the actual view, not overridable byteLength, buffer, valueOf or iterator properties. */
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const byteLengthOf = Object.getOwnPropertyDescriptor(typedArray, "byteLength")!.get!;
const bufferOf = Object.getOwnPropertyDescriptor(typedArray, "buffer")!.get!;

// null retains only the size verdict. An unusable transport has no request to judge.
function capture(bytes: Uint8Array): Buffer | null | undefined {
  if (!types.isUint8Array(bytes) || types.isSharedArrayBuffer(bufferOf.call(bytes))) return;
  const size: unknown = byteLengthOf.call(bytes);
  if (typeof size !== "number") return;
  if (size > MAX_CONTROL_REQUEST_BYTES) return null;
  const copy = Buffer.alloc(size);
  try {
    copy.set(bytes);
    return copy;
  } catch (error) {
    copy.fill(0);
    // Detached and out-of-bounds views cannot establish even an empty submission.
    if (error instanceof TypeError) return;
    throw error;
  }
}

/** Only for a newly claimed daemon submission. No prior verification or caller-supplied event is trusted. */
export async function claimCancellation(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  settings: ClaimSettings,
  submissionId: string,
  bytes: Uint8Array,
  io?: EventLogFileIo,
): Stored<ClaimResult> {
  const result = await run<Result<ClaimResult, ControlStoreError>>(async () => {
    if (!validSubmissionId(submissionId)) fail("invalid_submission");
    const input = capture(bytes);
    if (input === undefined) return ok(unclaimed("invalid_input"));
    try {
      const policy = { ...settings };
      const scope = { ...options, writeLimits: { ...options.writeLimits } };
      return await withControlStore<ClaimResult>(
        sqlite,
        scope,
        "write",
        async (store) => {
          await store.check();
          const result = prepare(store, policy, submissionId, input);
          if (result.kind === "unclaimed") return ok(result);
          const done = await store.publish(result.intent, result.next);
          if (!done.ok) return done;
          if (done.value.kind !== "completed") fail("store_set_diverged");
          return ok(result.receipt);
        },
        io,
      );
    } finally {
      input?.fill(0);
    }
  }, "invalid_work_state");
  return result.ok ? result.value : result;
}

/** Internal read for a daemon-owned file after startup. Never route a request by a caller-supplied ID. */
export function findControlSubmission(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  submissionId: string,
): Stored<ControlReceipt | null> {
  return withControlStore(sqlite, options, "read", async (store) => {
    const submission = await readSubmission(store, submissionId);
    return ok(submission && receipt(submission.event));
  });
}

/** Read only the event bound to this specific daemon-owned submission. */
export async function readSubmission(store: WorkSession, submissionId: string) {
  const { queue, base, history } = store;
  if (!validSubmissionId(submissionId)) fail("invalid_submission");
  await store.check();
  return withinTransaction(queue, "BEGIN", () => {
    requireQueue(queue, base, null);
    const row = one(
      queue,
      "SELECT event_id,kind,delivery FROM main.control_submissions WHERE submission_id=?",
      submissionId,
    );
    if (!row) return null;
    const delivery = row["delivery"];
    if (!isDeliveryState(delivery)) fail("store_set_diverged");
    const id = entity("event", row["event_id"]);
    if (!id) fail("store_set_diverged");
    const event =
      row["kind"] === "original"
        ? history.cancellations.accepted.get(id)?.event
        : history.cancellations.refused.get(id);
    if (!event) fail("store_set_diverged");
    return { event, delivery };
  });
}
