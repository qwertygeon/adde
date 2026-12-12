import {
  executeCommand,
  isEngineCommit,
  nextEntityId,
  ok,
  type DomainDeps,
  type EventId,
  type Result,
  type UtcInstant,
  type WorkAggregate,
} from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import type { CancellationCompleted, CancellationOutcome } from "./cancellation-codec.js";
import type { Acceptance } from "./cancellation-fold.js";
import {
  completionResponse,
  lookupCancellation,
  refusalResponse,
  type CancellationHistoryReader,
  type CompletionResponse,
  type OriginalCancellation,
  type RefusalResponse,
} from "./cancellation-history.js";
import { readSubmission } from "./control-claim.js";
import { entity } from "./event-fields.js";
import { prepareCancellationCommit } from "./event-log.js";
import type { EventLogAnchor, EventLogFileIo } from "./event-log-file.js";
import { fail, run, value } from "./store-files.js";
import { verifyAnchor } from "./store-initialization.js";
import { readQueueHistory } from "./work-history.js";
import { persistWorkIntent, prepareSettlementIntent } from "./work-intent.js";
import {
  confirmedCancellationLog,
  withControlStore,
  type ControlHoldError,
  type ControlStoreError,
  type WorkSession,
  type CancellationStoreOptions,
} from "./work-store-session.js";

export interface SettlementSettings {
  readonly deps: DomainDeps;
  readonly clock: () => UtcInstant;
  readonly maxRefusalBytes: number;
}
type Answer = CompletionResponse | RefusalResponse | null;
interface ConfirmedEffect {
  readonly type: "effect";
  readonly acceptanceId: EventId;
  readonly anchor: EventLogAnchor;
}

function completion(
  record: Acceptance,
  causationId: EventId,
  outcome: CancellationOutcome,
  settings: SettlementSettings,
): CancellationCompleted {
  const { projectId, correlationId } = record.event;
  const { ids } = settings.deps;
  return {
    schemaVersion: 1,
    id: nextEntityId(ids, "event"),
    type: "control_request_completed",
    occurredAt: settings.clock(),
    projectId,
    correlationId,
    causationId,
    actorSource: "unknown",
    commit: { id: nextEntityId(ids, "commit"), index: 1, count: 1 },
    payload: { v: 1, outcome },
  };
}

// Only a failure of the domain's first commit ID allocation is a known pre-commit failure.
// An event ID failure, a repeated ID or a storage failure cannot stand in for it.
function decide(
  record: Acceptance,
  causationId: EventId,
  aggregate: WorkAggregate,
  settings: SettlementSettings,
) {
  if (Object.keys(aggregate.tasks).length !== 0) fail("unsupported_work_commit");
  const { requestId, keyId } = record.event.payload;
  const { deps } = settings;
  const allocationFailed = new Error("commit_id_allocation_failed");
  const guarded: DomainDeps = {
    ...deps,
    ids: {
      next(kind) {
        if (kind !== "commit") return deps.ids.next(kind);
        try {
          return nextEntityId(deps.ids, "commit");
        } catch {
          throw allocationFailed;
        }
      },
    },
  };
  const expectedRevision = record.initialRevision;
  const now = settings.clock();
  let judgment;
  try {
    judgment = executeCommand(guarded, aggregate, {
      kind: "cancel_work",
      expectedRevision,
      meta: { now, actorSource: "unknown", causationId },
      origin: {
        kind: "control_request",
        actorSource: "unknown",
        controlRequestId: requestId,
        keyId,
      },
    });
  } catch (cause) {
    if (cause !== allocationFailed) throw cause;
    return completion(
      record,
      causationId,
      {
        kind: "failed",
        code: "commit_id_allocation_failed",
        stage: "before_work_commit",
      },
      settings,
    );
  }
  if (judgment.kind === "committed") {
    const { commit } = judgment;
    const event = commit.events[0];
    if (
      !isEngineCommit(commit) ||
      commit.events.length !== 1 ||
      event?.type !== "work_canceled" ||
      event.workId !== record.event.payload.target ||
      event.commit.id !== commit.id ||
      event.causationId !== causationId
    )
      fail("unsupported_work_commit");
    return event;
  }
  if (judgment.record) fail("unsupported_work_commit");
  const code = judgment.rejection.reason;
  if (code === "revision_mismatch") {
    return completion(
      record,
      causationId,
      {
        kind: "rejected",
        code,
        expectedRevision,
        observedRevision: aggregate.work.revision,
      },
      settings,
    );
  }
  if (code !== "terminal_subject" && code !== "invalid_input") fail("invalid_work_state");
  return completion(record, causationId, { kind: "rejected", code }, settings);
}

/** One lease covers the judgment and one commit, including the final queue transaction. */
async function advance(
  store: WorkSession,
  settings: SettlementSettings,
  submissionId: string,
  prior?: ConfirmedEffect,
): Promise<Result<Answer | ConfirmedEffect, ControlHoldError>> {
  const { base, history, prefix, options } = store;
  const submission = await readSubmission(store, submissionId);
  const event = submission?.event;
  if (prior) {
    verifyAnchor(prefix.subarray(0, prior.anchor.end), base.anchor.identity, prior.anchor);
    if (event?.id !== prior.acceptanceId) fail("store_set_diverged");
  }
  if (!event) return ok(null);
  if (event.type === "control_request_refused")
    return ok(submission.delivery === "waiting" ? refusalResponse(base.projectId, event) : null);
  const acceptanceId = entity("event", event.id);
  const record = history.cancellations.accepted.get(event.id);
  if (!acceptanceId || !record || (prior && !record.effect)) fail("store_set_diverged");
  // A competing handler can finish and deliver after our first lease. Check its proof
  // before suppressing the already published response.
  if (submission.delivery !== "waiting") {
    if (!record.completion) fail("store_set_diverged");
    return ok(null);
  }
  const { requestId, target } = event.payload;
  if (record.completion)
    return ok(completionResponse(base.projectId, requestId, record.completion));
  const work = history.works.get(target);
  if (!work) fail("store_set_diverged");
  const change = record.effect
    ? completion(record, acceptanceId, record.effect, settings)
    : decide(record, acceptanceId, work.aggregate, settings);
  const { bytes } = value(
    prepareCancellationCommit(change, base.projectId, {
      ...options.writeLimits,
      maxRefusalBytes: settings.maxRefusalBytes,
    }),
  );
  if (
    bytes.length > options.maxAppendBytes ||
    bytes.length > options.maxSegmentBytes - prefix.length
  )
    fail("append_limit");
  const next = readQueueHistory(Buffer.concat([prefix, bytes]), base);
  const intent = prepareSettlementIntent(base, history, next, bytes);
  await store.check();
  persistWorkIntent(store.queue, intent);
  const published = await store.publish(intent, next);
  if (!published.ok) return published;
  if (published.value.kind !== "completed") fail("store_set_diverged");
  const confirmed = published.value.history.cancellations.accepted.get(acceptanceId);
  if (change.type === "work_canceled") {
    if (confirmed?.effect?.commitId !== change.commit.id) fail("store_set_diverged");
    return ok({ type: "effect", acceptanceId, anchor: published.value.anchor });
  }
  if (!confirmed?.completion || confirmed.completion.id !== change.id) fail("store_set_diverged");
  return ok(completionResponse(base.projectId, requestId, confirmed.completion));
}

/** Internal daemon use only. This does not publish, collect or infer delivery from file absence. */
export async function settleCancellation(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  settings: SettlementSettings,
  submissionId: string,
  io?: EventLogFileIo,
): Promise<Result<Answer, ControlStoreError>> {
  const result = await run<Result<Answer, ControlStoreError>>(async () => {
    const scope = { ...options, writeLimits: { ...options.writeLimits } };
    const policy = { ...settings };
    const step = (prior?: ConfirmedEffect) =>
      withControlStore(
        sqlite,
        scope,
        "write",
        (store) => advance(store, policy, submissionId, prior),
        io,
      );
    const first = await step();
    if (!first.ok) return first;
    if (first.value?.type !== "effect") return ok(first.value);
    const second = await step(first.value);
    if (!second.ok) return second;
    if (second.value !== null && second.value.type !== "control_request_completed")
      fail("store_set_diverged");
    return ok(second.value);
  }, "invalid_work_state");
  return result.ok ? result.value : result;
}

/** Resolve the project from the trusted configuration. Only inspect the query after authorization. */
export function lookupStoredCancellation(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  query: Pick<OriginalCancellation, "op" | "target" | "requestId">,
  canReadHistory: CancellationHistoryReader["canReadHistory"],
): ReturnType<typeof lookupCancellation> {
  const scope = { ...options };
  return lookupCancellation(
    {
      projectId: scope.projectId,
      storeSetId: scope.storeSetId,
      get op() {
        return query.op;
      },
      get target() {
        return query.target;
      },
      get requestId() {
        return query.requestId;
      },
    },
    {
      canReadHistory,
      confirmed: () => confirmedCancellationLog(sqlite, scope),
    },
  );
}
