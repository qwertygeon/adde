import { isDeepStrictEqual } from "node:util";
import {
  createNotionWork,
  type DomainDeps,
  isEngineCommit,
  ok,
  type CommitId,
  type DomainCommit,
  type Result,
  type WorkAggregate,
  type WorkId,
} from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import { isNotionCreation } from "./event-codec.js";
import type { EventLogAnchor, EventLogFileIo } from "./event-log-file.js";
import { verifiedDraft } from "./notion-input.js";
import { prepareEventCommit } from "./event-log.js";
import { fail, run, value, type StoreInitializationError } from "./store-files.js";
import { readQueueHistory, type WorkHistory } from "./work-history.js";
import {
  confirmReceipts,
  persistWorkIntent,
  prepareWorkIntent,
  queueWrite,
  readBoundary,
  type WorkBoundary,
  versionOf,
  type WorkVersion,
} from "./work-intent.js";
import {
  receiptDocumentId,
  makeReceipt,
  matchSubmission,
  parseSubmission,
  receiptForWork,
  recordSubmission,
  type SubmissionMatch,
  type SubmissionReceipt,
  type WorkSubmission,
} from "./work-receipts.js";
import {
  withPublication,
  withWorkStore,
  type ControlHoldError,
  type WorkSession,
  type WorkStoreOptions,
} from "./work-store-session.js";

export type { WorkStoreOptions } from "./work-store-session.js";
export type { WorkSubmission, SubmissionReceipt, SubmissionMatch } from "./work-receipts.js";

export interface WorkChange {
  /** The read used to decide this change. Null permits confirmed lookup only. */
  readonly basis: WorkStoreSnapshot | null;
  readonly commit: DomainCommit;
  /** null only for creation. Both counters come from the aggregate used for the decision. */
  readonly expected: WorkVersion | null;
  /** Verified local submission evidence. This value never authorizes creation. */
  readonly submission?: WorkSubmission;
}

export interface StoredChange {
  readonly kind: "committed" | "replayed" | "linked" | "conflict";
  readonly commitId: CommitId;
  readonly workId: WorkId;
  readonly receipt: SubmissionReceipt | null;
}

export interface WorkStoreSnapshot {
  readonly anchor: EventLogAnchor;
  readonly works: readonly WorkAggregate[];
}

type StoreResult<T> = Promise<Result<T, StoreInitializationError>>;

// Keep the exact durable cursor private. A caller-supplied revision or a copy of the
// public view cannot establish the log position used to decide a new change.
const boundaries = new WeakMap<WorkStoreSnapshot, WorkBoundary>();

function snapshot<T extends object>(
  history: WorkHistory,
  base: WorkBoundary,
  extra: T,
): WorkStoreSnapshot & T {
  const view = Object.freeze({
    ...extra,
    anchor: Object.freeze({ ...base.anchor }),
    works: Object.freeze(Array.from(history.works.values(), (item) => item.aggregate)),
  });
  boundaries.set(view, base);
  return view;
}

function currentBasis(store: WorkSession, basis: WorkStoreSnapshot | null): boolean {
  return basis !== null && isDeepStrictEqual(boundaries.get(basis), store.base);
}

/** Explicit startup, including legacy initialization, interrupted appends and projection repair. */
export function recoverWorkStore(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  io?: EventLogFileIo,
): Promise<
  Result<
    WorkStoreSnapshot & { readonly kind: "ready" | "completed" | "discarded" },
    StoreInitializationError | ControlHoldError
  >
> {
  return withPublication(
    sqlite,
    options,
    "startup",
    async (store) => {
      const result = await store.publish(
        store.pending?.intent ?? null,
        store.pending?.history ?? store.history,
      );
      if (!result.ok) return result;
      const base = readBoundary(store.queue, store.options);
      if (!isDeepStrictEqual(base.anchor, result.value.anchor)) fail("store_set_diverged");
      return ok(snapshot(result.value.history, base, { kind: result.value.kind }));
    },
    io,
  );
}

export function readWorkStore(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
): StoreResult<WorkStoreSnapshot> {
  return withWorkStore(sqlite, options, "read", async (store) => {
    await store.check();
    return snapshot(store.history, store.base, {});
  });
}

function match(
  store: WorkSession,
  input: WorkSubmission,
  candidateDocumentId?: string,
): SubmissionMatch {
  const found = matchSubmission(store.queue, store.base.projectId, input);
  if (found.kind !== "new") {
    const work = store.history.works.get(found.receipt.workId);
    if (!work || work.creationId !== found.receipt.commitId) fail("store_set_diverged");
    if (work.aggregate.work.source.kind === "notion_submission") fail("invalid_submission");
    const originalDocumentId = receiptDocumentId(work.aggregate.work.source);
    if (originalDocumentId === null) fail("store_set_diverged");
    if (candidateDocumentId !== undefined && candidateDocumentId !== originalDocumentId)
      fail("invalid_submission");
  }
  return found;
}

/** Pure lookup of a confirmed receipt, including after a lost response. */
export function findWorkSubmission(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  submission: WorkSubmission,
): StoreResult<SubmissionMatch> {
  return run(async () => {
    const input = parseSubmission(submission);
    return value(
      await withWorkStore(sqlite, options, "read", async (store) => {
        await store.check();
        return match(store, input);
      }),
    );
  }, "invalid_submission");
}

function recordKnown(
  store: WorkSession,
  input: WorkSubmission,
  candidate?: {
    readonly documentId: string;
    readonly basis: WorkChange["basis"];
    readonly existing?: Pick<StoredChange, "workId" | "commitId">;
  },
): StoredChange | null {
  return queueWrite(store.queue, store.base, null, () => {
    const found = match(store, input, candidate?.documentId);
    const existing = candidate?.existing;
    if (found.kind === "new") return null;
    if (
      existing &&
      (found.receipt.workId !== existing.workId || found.receipt.commitId !== existing.commitId)
    )
      fail("invalid_submission");
    if (found.kind !== "exact") {
      const disposition = recordSubmission(
        store.queue,
        store.base.projectId,
        input,
        found,
        !candidate || currentBasis(store, candidate.basis),
      );
      if (disposition === "stale") fail("stale_work_base");
      if (disposition === "recorded") confirmReceipts(store.queue);
    }
    const { receipt } = found;
    return {
      kind: found.kind === "exact" ? "replayed" : found.kind === "alias" ? "linked" : "conflict",
      receipt,
      workId: receipt.workId,
      commitId: receipt.commitId,
    };
  });
}

/**
 * Link an independently verified submission by its original page or row.
 * Without a creation candidate, the caller owns the source and submitter check.
 */
export function linkWorkSubmission(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  submission: WorkSubmission,
): StoreResult<StoredChange | null> {
  return run(async () => {
    const input = parseSubmission(submission);
    return value(
      await withWorkStore(sqlite, options, "write", async (store) => {
        await store.check();
        return recordKnown(store, input);
      }),
    );
  }, "invalid_submission");
}

/**
 * Store an authorized decision. A racing candidate can converge on a verified submission
 * from the same note. A confirmed commit must also name the very same creation and Work.
 */
export function commitWork(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  request: WorkChange,
  io?: EventLogFileIo,
): StoreResult<StoredChange> {
  return run<StoredChange>(async () => {
    const { basis, commit, expected, submission } = request;
    if (!isEngineCommit(commit)) fail("invalid_commit");
    const first = commit.events[0];
    if (
      !first?.workId ||
      (first.type !== "work_created" && first.type !== "work_planning_started") ||
      commit.events.length !== 1 ||
      first.commit.id !== commit.id
    )
      fail("unsupported_work_commit");
    if (isNotionCreation(first)) fail("invalid_submission");
    const workId = first.workId;
    const version = expected === null ? null : { ...expected };
    if ((first.type === "work_created") !== (version === null)) fail("stale_work_base");
    const input = submission === undefined ? null : parseSubmission(submission);
    const documentId =
      first.type === "work_created" ? receiptDocumentId(first.payload.source) : null;
    const id = commit.id;
    // Evaluate the caller's bounded input once. A prior result is retrievable under smaller limits.
    const limits = options.writeLimits;
    const prepared = limits && prepareEventCommit(commit.events, options.projectId, limits);
    return value(
      await withWorkStore<StoredChange>(
        sqlite,
        options,
        "write",
        async (store) => {
          const { base, history, prefix } = store;
          if (first.projectId !== base.projectId) fail("invalid_commit");
          const existing = history.commits.find((item) => item.id === id);
          if (existing) {
            const original = value(prepareEventCommit(commit.events, base.projectId));
            if (!original.bytes.equals(prefix.subarray(existing.start, existing.end)))
              fail("repeated_commit_id");
          } else {
            const prior = versionOf(history, workId);
            if (prior?.commitSeq !== version?.commitSeq || prior?.revision !== version?.revision) {
              fail("stale_work_base");
            }
          }
          if (input) {
            if (documentId === null) fail("invalid_submission");
            await store.check();
            const known = recordKnown(store, input, {
              documentId,
              basis,
              ...(existing && { existing: { workId, commitId: id } }),
            });
            if (known) return known;
            if (existing) fail("invalid_submission");
          }
          if (existing) {
            const receipt =
              first.type === "work_created"
                ? receiptForWork(store.queue, base.projectId, workId)
                : null;
            if (receipt && (receipt.commitId !== id || documentId === null))
              fail("store_set_diverged");
            return { kind: "replayed", workId, commitId: id, receipt };
          }
          if (!currentBasis(store, basis)) fail("stale_work_base");
          if (!prepared) fail("invalid_write_limits");
          const { bytes } = value(prepared);
          const receipt = input && makeReceipt(base.projectId, workId, id, input);
          await publishWork(store, bytes, receipt);
          return { kind: "committed", workId, commitId: id, receipt };
        },
        io,
      ),
    );
  }, "invalid_work_state");
}

/** The registered reader holds the lease and rechecked both the row and page.
 * Generic Work commands may never provide this source, including through commit replay. */
export async function publishNotionDraft(
  store: WorkSession,
  deps: DomainDeps,
  submission: WorkSubmission,
) {
  const request = verifiedDraft(submission);
  if (!request || request.projectId !== store.base.projectId) fail("invalid_submission");
  const input = parseSubmission(submission);

  const created = createNotionWork(deps, request);
  if (created.kind !== "committed") fail("invalid_submission");
  const { commit } = created;
  const first = commit.events[0];
  if (
    !isEngineCommit(commit) ||
    commit.events.length !== 1 ||
    !isNotionCreation(first) ||
    !first.workId ||
    first.projectId !== store.base.projectId ||
    first.commit.id !== commit.id ||
    store.history.works.has(first.workId)
  )
    fail("invalid_commit");
  const receipt = makeReceipt(store.base.projectId, first.workId, commit.id, input);
  const { bytes } = value(
    prepareEventCommit(commit.events, store.base.projectId, store.options.writeLimits),
  );
  await publishWork(store, bytes, receipt);
  return { kind: "committed" as const, workId: first.workId, commitId: commit.id, receipt };
}

async function publishWork(store: WorkSession, bytes: Buffer, receipt: SubmissionReceipt | null) {
  const { base, history, prefix } = store;
  if (
    bytes.length > store.options.maxAppendBytes ||
    bytes.length > store.options.maxSegmentBytes - prefix.length
  )
    fail("append_limit");
  const next = readQueueHistory(Buffer.concat([prefix, bytes]), base);
  const intent = prepareWorkIntent(base, history, next, bytes, receipt);
  await store.check();
  persistWorkIntent(store.queue, intent);
  const published = await store.publish(intent, next);
  if (!published.ok || published.value.kind !== "completed") fail("invalid_work_state");
}
