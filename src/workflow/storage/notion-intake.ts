import { resolve } from "node:path";
import {
  err,
  ok,
  type DomainDeps,
  type ProjectId,
  type Result,
  type UtcInstant,
} from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import type { EventLogFileIo } from "./event-log-file.js";
import {
  confirmObservation,
  confirmSnapshot,
  identifier,
  readRegistration,
  observeSubmission,
  readSnapshot,
  requireInput,
  IntakeError,
  type NotionFailure,
  type NotionRegistration,
  type ObservedSubmission,
} from "./notion-input.js";
import { fail } from "./store-files.js";
import { publishNotionDraft, type StoredChange, type WorkStoreOptions } from "./work-store.js";
import { withWorkStore, type WorkSession } from "./work-store-session.js";
import { confirmReceipts, queueWrite } from "./work-intent.js";
import {
  matchOrigin,
  recordConflict,
  recordNotionLink,
  type SubmissionReceipt,
  type WorkSubmission,
} from "./work-receipts.js";
export type {
  NotionFailure,
  NotionRegistration,
  NotionSubmissionRow,
  NotionPage,
} from "./notion-input.js";
export interface NotionHost {
  readonly registration: NotionRegistration;
  readonly deps: DomainDeps;
  readonly clock: () => UtcInstant;
  readonly readSubmission: (id: string) => Promise<unknown>;
  readonly readPage: (id: string) => Promise<unknown>;
  readonly verifyWake?: (
    projectId: ProjectId,
    submissionId: string,
    request: unknown,
  ) => Promise<boolean>;
  readonly diagnose: (reason: NotionFailure) => Promise<void>;
}
type Submitted = Pick<StoredChange, "commitId" | "workId"> & {
  readonly kind: "committed" | "replayed" | "linked";
  readonly receipt: SubmissionReceipt;
};
type Outcome = Result<Submitted, NotionFailure>;

function inspect(
  store: WorkSession,
  row: ObservedSubmission,
  verified?: WorkSubmission,
): Submitted | "needs_snapshot" | "conflict" | "create" {
  const { queue, base, history } = store;
  return queueWrite(queue, base, null, () => {
    const match = matchOrigin(queue, history, row);
    if (match.kind === "new") return verified ? "create" : "needs_snapshot";
    const { receipt } = match;
    if (match.kind === "conflict") {
      if (recordConflict(queue, history, row, match) === "recorded") confirmReceipts(queue);
      return "conflict";
    }
    if (match.kind === "alias") {
      if (!verified) return "needs_snapshot";
      recordNotionLink(queue, history, row, verified, receipt);
      confirmReceipts(queue);
    }
    return {
      kind: match.kind === "exact" ? "replayed" : "linked",
      workId: receipt.workId,
      commitId: receipt.commitId,
      receipt,
    };
  });
}

// A poll and an authenticated wake can use different readers in the same
// daemon. Only their local transactions queue here. The file lease still
// protects the store across processes and other classes of writer.
const writers = new Map<string, Promise<void>>();

async function fromProvider<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new IntakeError("provider_unavailable");
  }
}

/** Register one local reader. External input may only select a row to re-read. */
export function createNotionIntake(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  host: NotionHost,
  io?: EventLogFileIo,
) {
  const settings = Object.freeze({
    ...options,
    writeLimits: Object.freeze({ ...options.writeLimits }),
  });
  const { projectId } = settings;
  const { clock, diagnose, readSubmission, readPage, verifyWake, deps } = host;
  let config: NotionRegistration | undefined;
  try {
    config = readRegistration(host.registration, projectId);
  } catch {
    config = undefined;
  }
  const writerKey = JSON.stringify([
    typeof settings.configRoot === "string" ? resolve(settings.configRoot) : null,
    settings.projectSlug,
  ]);
  function transact(row: ObservedSubmission, verified?: WorkSubmission) {
    const registration = config;
    const action = (writers.get(writerKey) ?? Promise.resolve()).then(async () => {
      requireInput(registration, "registration_invalid");
      const result = await withWorkStore(
        sqlite,
        settings,
        "write",
        async (store) => {
          await store.check();
          const current = inspect(store, row, verified);
          if (current !== "create") return current;
          if (!verified) fail("invalid_submission");
          return publishNotionDraft(store, deps, verified);
        },
        io,
      );
      if (!result.ok) {
        const { error } = result;
        throw new IntakeError(
          error === "queue_read_failed" || error === "invalid_commit" ? error : "store_unavailable",
        );
      }
      requireInput(result.value !== "conflict", "conflict");
      return result.value;
    });
    const release = () => {
      if (writers.get(writerKey) === held) writers.delete(writerKey);
    };
    const held: Promise<void> = action.then(release, release);
    writers.set(writerKey, held);
    return action;
  }
  async function receive(id: string, control?: { request: unknown }): Promise<Outcome> {
    try {
      const registration = config;
      requireInput(registration, "registration_invalid");
      requireInput(identifier(id), "unverified_source");
      if (control) {
        try {
          requireInput(
            verifyWake && (await verifyWake(projectId, id, control.request)) === true,
            "control_unverified",
          );
        } catch {
          throw new IntakeError("control_unverified");
        }
      }
      const read = async () =>
        observeSubmission(registration, id, await fromProvider(() => readSubmission(id)), clock());
      const initial = await read();
      const prior = await transact(initial);
      if (prior !== "needs_snapshot") return ok(prior);
      let snapshot: WorkSubmission;
      try {
        snapshot = readSnapshot(initial, await fromProvider(() => readPage(initial.origin.pageId)));
      } catch (failure) {
        // Another reader may have committed while the page was in flight.
        // A fresh, unchanged row may replay it, never create or link a draft.
        const observed = await read();
        confirmObservation(initial, observed);
        const prior = await transact(observed);
        if (prior === "needs_snapshot") throw failure;
        return ok(prior);
      }
      const current = await read();
      const stored = await transact(current, confirmSnapshot(initial, current, snapshot));
      requireInput(stored !== "needs_snapshot", "store_unavailable");
      return ok(stored);
    } catch (cause) {
      const reason = cause instanceof IntakeError ? cause.reason : "provider_unavailable";
      try {
        await diagnose(reason);
      } catch {
        return err("diagnostic_unavailable");
      }
      return err(reason);
    }
  }
  return Object.freeze({
    poll: (submissionId: string) => receive(submissionId),
    wake: (submissionId: string, request: unknown) => receive(submissionId, { request }),
  });
}
