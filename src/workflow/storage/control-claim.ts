import { types } from "node:util";
import { MAX_CONTROL_REQUEST_BYTES } from "../control/envelope.js";
import {
  CONTROL_SKEW_MS,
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
import type { CancellationAccepted, ReplayRefused } from "./cancellation-codec.js";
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

interface ReceiptFields {
  readonly eventId: EventId;
  readonly requestId: ControlRequestId;
}

export type ControlReceipt = ReceiptFields &
  ({ readonly kind: "accepted" } | { readonly kind: "refused"; readonly reason: "nonce_reused" });
/** The daemon must keep this submission pending for the appropriate handler or refusal audit. */
interface Unclaimed {
  readonly kind: "unclaimed";
  readonly reason: VerificationFailure | "unsupported_operation" | "unsupported_target";
}
type ClaimResult = ControlReceipt | Unclaimed;
type Stored<T> = Promise<Result<T, ControlStoreError>>;

function receipt(event: CancellationAccepted | ReplayRefused): ControlReceipt {
  const eventId = entity("event", event.id);
  if (!eventId) fail("invalid_work_state");
  const fields = { eventId, requestId: event.payload.requestId };
  return event.type === "control_request_accepted"
    ? { ...fields, kind: "accepted" }
    : { ...fields, kind: "refused", reason: event.payload.reason };
}

function prepare(
  store: WorkSession,
  settings: ClaimSettings,
  submissionId: string,
  bytes: Uint8Array,
) {
  const { queue, base, history, prefix } = store;
  return queueWrite(queue, base, null, () => {
    requireUnusedSubmission(queue, submissionId);
    // Read the clock after acquiring the write transaction, including any lock wait.
    const now = settings.clock();
    const { skewMs = CONTROL_SKEW_MS, maxRequestBytes } = settings;
    const replay: { evidence?: VerifiedReplay } = {};
    const checked = verifyInClaim(
      queue,
      store.paths,
      bytes,
      {
        projectId: base.projectId,
        storeSetId: base.storeSetId,
        now,
        skewMs,
        ...(maxRequestBytes !== undefined && { maxRequestBytes }),
      },
      (request) => {
        replay.evidence = request;
      },
    );
    const unclaimed = (reason: Unclaimed["reason"]): Unclaimed => ({ kind: "unclaimed", reason });
    const reused = checked.kind === "refused" && checked.reason === "nonce_reused";
    const request =
      checked.kind === "claim_candidate" ? checked.request : reused ? replay.evidence : undefined;
    if (!request) {
      if (checked.kind === "refused") return unclaimed(checked.reason);
      if (checked.kind === "human_decision_required") return unclaimed("unsupported_operation");
      fail("invalid_work_state");
    }
    if (request.op !== "work.cancel") return unclaimed("unsupported_operation");
    const target = entity("work", request.target);
    if (!target) return unclaimed("invalid_target");
    const work = history.works.get(target)?.aggregate.work;
    if (!work) return unclaimed("unsupported_target");
    const id = nextEntityId(settings.ids, "event");
    const common = {
      schemaVersion: 1 as const,
      id,
      occurredAt: now,
      projectId: base.projectId,
      actorSource: "unknown" as const,
      commit: { id: nextEntityId(settings.ids, "commit"), index: 1, count: 1 },
    };
    const identity = { requestId: request.id, keyId: request.keyId };
    const event: CancellationAccepted | ReplayRefused = reused
      ? {
          ...common,
          type: "control_request_refused",
          correlationId: id,
          payload: { ...identity, reason: "nonce_reused" },
        }
      : {
          ...common,
          type: "control_request_accepted",
          correlationId: work.correlationId,
          payload: { ...identity, op: "work.cancel", target },
        };
    const prepared = value(
      prepareCancellationCommit(event, base.projectId, {
        ...store.options.writeLimits,
        maxRefusalBytes: settings.maxRefusalBytes,
      }),
    );
    if (
      prepared.bytes.length > store.options.maxAppendBytes ||
      prepared.bytes.length > store.options.maxSegmentBytes - prefix.length
    )
      fail("append_limit");
    const next = readQueueHistory(Buffer.concat([prefix, prepared.bytes]), base);
    const mutation: ClaimMutation = {
      submissionId,
      target,
      nonce: request.nonce,
      requestedAt: request.requestedAt,
      skewMs,
    };
    const intent = prepareClaimIntent(base, next, prepared.bytes, mutation);
    if (intent.claim?.retainThroughMs !== request.retainNonceThroughMs) fail("invalid_work_state");
    insertIntent(queue, intent);
    return { kind: "prepared" as const, intent, next, receipt: receipt(event) };
  });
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
    if (!types.isUint8Array(bytes) || types.isSharedArrayBuffer(bytes.buffer))
      return ok({ kind: "unclaimed", reason: "invalid_input" });
    if (bytes.byteLength > MAX_CONTROL_REQUEST_BYTES)
      return ok({ kind: "unclaimed", reason: "too_large" });
    const input = Buffer.from(bytes);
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
      input.fill(0);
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
