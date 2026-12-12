import {
  evolveCommit,
  isTerminalWorkState,
  type WorkId,
  type WorkRecord,
} from "../domain/index.js";
import type {
  CancellationAccepted,
  CancellationCompleted,
  CancellationEffect,
  CancellationOutcome,
  ControlRefused,
  CancellationEvent,
} from "./cancellation-codec.js";
import { fail } from "./store-files.js";
import type { StoredWork } from "./work-history.js";

export type Success = Extract<CancellationOutcome, { kind: "succeeded" }>;
export interface Acceptance {
  readonly event: CancellationAccepted;
  readonly initialRevision: number;
  readonly terminalAtAcceptance: boolean;
  readonly effect?: Success;
  readonly completion?: CancellationCompleted;
}
export interface CancellationRecords {
  readonly accepted: ReadonlyMap<string, Acceptance>;
  readonly refused: ReadonlyMap<string, ControlRefused>;
}

type Policy = "interchange" | "queue";

function applyEffect(
  record: Acceptance,
  effect: CancellationEffect,
  current: StoredWork,
  policy: Policy,
) {
  const { target, requestId, keyId } = record.event.payload;
  const { origin } = effect.payload;
  if (
    record.effect ||
    (policy === "queue" && record.initialRevision !== current.aggregate.work.revision) ||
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

function checkCompletion(
  record: Acceptance,
  event: CancellationCompleted,
  work: WorkRecord,
  policy: Policy,
) {
  const { outcome } = event.payload;
  if (outcome.kind === "succeeded") {
    if (record.effect?.commitId !== outcome.commitId || record.effect.revision !== outcome.revision)
      fail("invalid_work_state");
    return;
  }
  if (record.effect) fail("invalid_work_state");
  // Interchange permits a later cancellation between judgment and recording. The queue
  // holds a single writer lease from a failed or rejected judgment through its commit.
  const terminal = isTerminalWorkState(work.state);
  if (outcome.kind === "failed") {
    if (
      record.terminalAtAcceptance ||
      (policy === "queue" && (terminal || work.revision !== record.initialRevision))
    )
      fail("invalid_work_state");
    return;
  }
  // The domain checks input shape before checking whether the Work is terminal.
  if (outcome.code === "invalid_input") return;
  if (outcome.code === "terminal_subject") {
    if (!terminal) fail("invalid_work_state");
    return;
  }
  if (
    policy === "queue" &&
    (terminal ||
      outcome.expectedRevision !== record.initialRevision ||
      outcome.observedRevision !== work.revision)
  )
    fail("invalid_work_state");
  // Each ordinary Work commit advances exactly one revision. Control entries advance none.
  const lastLive = terminal ? work.revision - 1 : work.revision;
  if (outcome.observedRevision < record.initialRevision || outcome.observedRevision > lastLive)
    fail("invalid_work_state");
}

export function cancellationFold(policy: Policy) {
  const accepted = new Map<string, Acceptance>(),
    refused = new Map<string, ControlRefused>();
  function apply(works: Map<WorkId, StoredWork>, event: CancellationEvent) {
    if (event.type === "control_request_refused") {
      refused.set(event.id, event);
      return;
    }
    if (event.type === "control_request_accepted") {
      const work = works.get(event.payload.target)?.aggregate.work;
      if (!work || event.correlationId !== work.correlationId) fail("invalid_work_state");
      accepted.set(event.id, {
        event,
        initialRevision: work.revision,
        terminalAtAcceptance: isTerminalWorkState(work.state),
      });
      return;
    }
    const record = accepted.get(event.causationId);
    if (!record || record.completion || record.event.correlationId !== event.correlationId)
      fail("invalid_work_state");
    const { target } = record.event.payload;
    const current = works.get(target);
    if (!current) fail("invalid_work_state");
    if (event.type === "work_canceled") {
      const { aggregate, success } = applyEffect(record, event, current, policy);
      works.set(target, { ...current, aggregate });
      accepted.set(event.causationId, { ...record, effect: success });
    } else {
      checkCompletion(record, event, current.aggregate.work, policy);
      accepted.set(event.causationId, { ...record, completion: event });
    }
  }

  const records: CancellationRecords = { accepted, refused };
  return { apply, records };
}
