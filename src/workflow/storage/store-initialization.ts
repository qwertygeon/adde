import { migrateInitialization, requireCurrentStores } from "./store-migration.js";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseEntityId, type Result } from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import {
  fail,
  value,
  run,
  inspectDatabase,
  checkDatabase,
  withDatabase,
  observePaths,
  type InitializationPaths,
  type DatabaseFile,
  type StoreInitializationError,
  type StoreInitializationOptions,
} from "./store-files.js";
export type { StoreInitializationError, StoreInitializationOptions } from "./store-files.js";
import {
  withEventLogWriter,
  type EventLogAnchor,
  type EventLogFileIo,
  type EventLogWriter,
} from "./event-log-file.js";
import { prepareEventCommit, scanEventLog } from "./event-log.js";
import {
  applyInitializationProjection,
  beginInitialization,
  configureInitializationDb,
  confirmInitialization,
  initializeProjectionSchema,
  markInitializationLogFailure,
  readInitializationProjection,
  readInitializationQueue,
  type InitialStoreIntent,
  type InitializationProjectionState,
  type InitializationQueueState,
} from "./store-init-sqlite.js";

export type StoreInitializationResult =
  | { readonly kind: "absent" }
  | (Omit<InitialStoreIntent, "bytes" | "commitId"> & {
      readonly kind: "initialized" | "already_initialized";
      readonly anchor: EventLogAnchor;
    });

function readQueue(
  sqlite: SqliteModule,
  paths: InitializationPaths,
  file: DatabaseFile,
  limit: number,
): Promise<InitializationQueueState> {
  return file.identity === null
    ? Promise.resolve({ kind: "empty" })
    : withDatabase(sqlite, paths, file, true, (db) => readInitializationQueue(db, limit));
}

function readProjection(
  sqlite: SqliteModule,
  paths: InitializationPaths,
  file: DatabaseFile,
): Promise<InitializationProjectionState> {
  return file.identity === null
    ? Promise.resolve({ kind: "empty" })
    : withDatabase(sqlite, paths, file, true, (db) => readInitializationProjection(db));
}

function decodeIntent(
  bytes: Uint8Array,
  projectId: InitialStoreIntent["projectId"],
  error: StoreInitializationError,
): InitialStoreIntent {
  const scan = scanEventLog(bytes, projectId);
  const commit = scan.commits[0];
  const event = commit?.events[0];
  if (
    scan.issue !== null ||
    scan.interruptedLine !== null ||
    scan.verifiedEnd !== bytes.length ||
    scan.commits.length !== 1 ||
    commit?.events.length !== 1 ||
    event?.type !== "store_set_initialized"
  ) {
    fail(error);
  }
  const eventId = parseEntityId("event", event.id);
  if (!eventId.ok) fail(error);
  return {
    projectId,
    storeSetId: event.payload.storeSetId,
    eventId: eventId.value,
    commitId: commit.id,
    occurredAt: event.occurredAt,
    bytes,
  };
}

function checkProjection(
  projection: InitializationProjectionState,
  intent: InitialStoreIntent,
  mustBeApplied: boolean,
): void {
  if (projection.kind === "empty") {
    if (mustBeApplied) fail("store_set_diverged");
    return;
  }
  if (
    projection.projectId !== intent.projectId ||
    projection.storeSetId !== intent.storeSetId ||
    projection.eventId !== intent.eventId ||
    projection.commitId !== intent.commitId
  ) {
    fail("store_set_diverged");
  }
}

function checkPending(db: DatabaseSync, intent: InitialStoreIntent): void {
  const queue = readInitializationQueue(db, intent.bytes.length);
  if (
    queue.kind !== "pending" ||
    queue.intent.projectId !== intent.projectId ||
    queue.intent.storeSetId !== intent.storeSetId ||
    !Buffer.from(queue.intent.bytes).equals(intent.bytes)
  ) {
    fail("store_set_diverged");
  }
  if (queue.failure !== null) fail(queue.failure);
}

export function verifyAnchor(bytes: Buffer, identity: string, anchor: EventLogAnchor): void {
  if (
    bytes.length !== anchor.end ||
    identity !== anchor.identity ||
    createHash("sha256").update(bytes).digest("hex") !== anchor.sha256
  ) {
    fail("store_set_diverged");
  }
}

type ObservedLog = { readonly identity: string; readonly bytes: Buffer } | null;

export async function verifyUnchangedLog(
  writer: EventLogWriter,
  expected: ObservedLog,
): Promise<void> {
  const log = value(await writer.inspectFirstSegment());
  if (
    log?.identity !== expected?.identity ||
    (log !== null && expected !== null && !log.bytes.equals(expected.bytes))
  ) {
    fail("store_set_diverged");
  }
  value(await writer.checkScope());
}

async function verifyWrittenLog(
  writer: EventLogWriter,
  intent: InitialStoreIntent,
  anchor: EventLogAnchor,
): Promise<void> {
  const log = value(await writer.inspectFirstSegment());
  if (!log || !log.bytes.equals(intent.bytes) || anchor.lastCommitId !== intent.commitId) {
    fail("store_set_diverged");
  }
  verifyAnchor(log.bytes, log.identity, anchor);
  value(await writer.checkScope());
}

function completed(
  kind: "initialized" | "already_initialized",
  { projectId, storeSetId, eventId, occurredAt }: InitialStoreIntent,
  anchor: EventLogAnchor,
): StoreInitializationResult {
  return { kind, projectId, storeSetId, eventId, occurredAt, anchor };
}

interface InitializationAttempt {
  readonly sqlite: SqliteModule;
  readonly paths: InitializationPaths;
  readonly writer: EventLogWriter;
  readonly intent: InitialStoreIntent;
  readonly projection: DatabaseFile;
  readonly observedLog: ObservedLog;
}

async function finishInitialization(
  { sqlite, paths, writer, intent, projection, observedLog }: InitializationAttempt,
  queue: DatabaseSync,
  checkQueue: () => Promise<void>,
  fresh: boolean,
): Promise<StoreInitializationResult> {
  await checkQueue();
  checkPending(queue, intent);
  await verifyUnchangedLog(writer, observedLog);
  const anchor = await withDatabase(sqlite, paths, projection, false, async (db, check) => {
    checkProjection(readInitializationProjection(db, intent), intent, false);
    await check();
    await verifyUnchangedLog(writer, observedLog);
    configureInitializationDb(db, "projection");
    initializeProjectionSchema(db);

    const appended = fresh
      ? await writer.appendPrepared(intent.bytes, null)
      : await writer.completeInitialization(intent.bytes);
    if (!appended.ok) {
      const reason =
        appended.error === "sync_failed"
          ? "log_unflushable"
          : appended.error === "append_uncertain"
            ? "log_io_uncertain"
            : null;
      if (reason === null)
        fail(appended.error === "base_mismatch" ? "store_set_diverged" : appended.error);
      try {
        await checkQueue();
        value(await writer.checkScope());
        markInitializationLogFailure(queue, intent, reason);
      } catch {
        console.warn("workflow_initialization_log_hold_failed");
      }
      fail(reason);
    }
    await check();
    await verifyWrittenLog(writer, intent, appended.value);
    applyInitializationProjection(db, intent, appended.value);
    return appended.value;
  });

  await verifyWrittenLog(writer, intent, anchor);
  await checkQueue();
  confirmInitialization(queue, intent, anchor);
  return completed("initialized", intent, anchor);
}

/** Start one local store set by persisting the original first event before its file append. */
export async function initializeStoreSet(
  sqlite: SqliteModule,
  input: StoreInitializationOptions,
  event: unknown,
  io?: EventLogFileIo,
): Promise<Result<StoreInitializationResult, StoreInitializationError>> {
  return run<StoreInitializationResult>(async () => {
    const options = { ...input };
    if (options.writeLimits === undefined) fail("invalid_write_limits");
    const prepared = value(prepareEventCommit([event], options.projectId, options.writeLimits));
    const intent = decodeIntent(prepared.bytes, options.projectId, "invalid_commit");
    if (prepared.bytes.length > options.maxAppendBytes) fail("append_limit");
    const paths = await observePaths(options);
    return value(
      await withEventLogWriter(
        { ...options, storeSetId: intent.storeSetId },
        async (writer) => {
          if (value(await writer.inspectFirstSegment()) !== null) fail("already_exists");
          const queue = await inspectDatabase(paths, paths.queue);
          if ((await readQueue(sqlite, paths, queue, options.maxSegmentBytes)).kind !== "empty") {
            fail("already_exists");
          }
          const projection = await inspectDatabase(paths, paths.projection);
          if ((await readProjection(sqlite, paths, projection)).kind !== "empty")
            fail("store_set_diverged");
          await requireCurrentStores({
            sqlite,
            paths,
            queue,
            projection,
            projectId: options.projectId,
            storeSetId: null,
            maxSegmentBytes: options.maxSegmentBytes,
          });
          await verifyUnchangedLog(writer, null);
          return withDatabase(sqlite, paths, queue, false, async (db, check) => {
            if (readInitializationQueue(db, options.maxSegmentBytes).kind !== "empty")
              fail("already_exists");
            await check();
            await verifyUnchangedLog(writer, null);
            configureInitializationDb(db, "queue");
            beginInitialization(db, intent);
            return finishInitialization(
              { sqlite, paths, writer, intent, projection, observedLog: null },
              db,
              check,
              true,
            );
          });
        },
        io,
      ),
    );
  });
}

function queueStoreSet(queue: InitializationQueueState): string | null {
  if (queue.kind === "pending") return queue.intent.storeSetId;
  return queue.kind === "applied" ? queue.storeSetId : null;
}

/** Startup and first-event recovery share the same lease. Never infer a new identity here. */
export async function resumeInitializationUnderLease(
  sqlite: SqliteModule,
  options: StoreInitializationOptions,
  paths: InitializationPaths,
  queueFile: DatabaseFile,
  writer: EventLogWriter,
  expectedSet: string | null,
  allowMissingProjection = false,
): Promise<StoreInitializationResult> {
  await checkDatabase(paths, queueFile);
  const queue = await readQueue(sqlite, paths, queueFile, options.maxSegmentBytes);
  if (queueStoreSet(queue) !== expectedSet) fail("store_set_diverged");
  const log = value(await writer.inspectFirstSegment());
  const projection = await inspectDatabase(paths, paths.projection);
  const state = await readProjection(sqlite, paths, projection);
  const check = async () => {
    await checkDatabase(paths, queueFile);
    await checkDatabase(paths, projection);
    await verifyUnchangedLog(writer, log);
  };
  const migrate = async (intent: InitialStoreIntent | null) => {
    await check();
    await migrateInitialization({
      sqlite,
      paths,
      queue: queueFile,
      projection,
      projectId: options.projectId,
      intent,
      maxSegmentBytes: options.maxSegmentBytes,
      check,
    });
    await requireCurrentStores({
      sqlite,
      paths,
      queue: queueFile,
      projection,
      projectId: options.projectId,
      storeSetId: expectedSet,
      maxSegmentBytes: options.maxSegmentBytes,
    });
    await check();
  };

  if (queue.kind === "empty") {
    if (log !== null || state.kind !== "empty") fail("store_set_diverged");
    await migrate(null);
    return { kind: "absent" };
  }
  if (queue.kind === "applied") {
    if (queue.projectId !== options.projectId || !log) fail("store_set_diverged");
    verifyAnchor(log.bytes, log.identity, queue.anchor);
    const intent = decodeIntent(log.bytes, options.projectId, "store_set_diverged");
    if (
      intent.storeSetId !== queue.storeSetId ||
      intent.eventId !== queue.eventId ||
      intent.commitId !== queue.anchor.lastCommitId
    )
      fail("store_set_diverged");
    checkProjection(state, intent, !allowMissingProjection);
    if (state.kind === "applied") {
      await withDatabase(sqlite, paths, projection, true, (db) =>
        readInitializationProjection(db, intent),
      );
    }
    await migrate(intent);
    await verifyWrittenLog(writer, intent, queue.anchor);
    return completed("already_initialized", intent, queue.anchor);
  }

  const { intent } = queue;
  if (
    intent.projectId !== options.projectId ||
    (log !== null && !log.bytes.equals(intent.bytes.subarray(0, log.bytes.length))) ||
    (state.kind === "applied" && log?.bytes.length !== intent.bytes.length)
  )
    fail("store_set_diverged");
  checkProjection(state, intent, false);
  await migrate(intent);
  if (queue.failure !== null) fail(queue.failure);
  return withDatabase(sqlite, paths, queueFile, false, async (db, checkQueue) => {
    checkPending(db, intent);
    await checkQueue();
    await verifyUnchangedLog(writer, log);
    configureInitializationDb(db, "queue");
    return finishInitialization(
      { sqlite, paths, writer, intent, projection, observedLog: log },
      db,
      checkQueue,
      false,
    );
  });
}

/** Resolve only the original first intent after inspecting the named log under the writer lease. */
export async function resumeStoreSetInitialization(
  sqlite: SqliteModule,
  input: StoreInitializationOptions,
  io?: EventLogFileIo,
): Promise<Result<StoreInitializationResult, StoreInitializationError>> {
  return run(async () => {
    const options = { ...input };
    const paths = await observePaths(options);
    const queue = await inspectDatabase(paths, paths.queue);
    const storeSetId = queueStoreSet(
      await readQueue(sqlite, paths, queue, options.maxSegmentBytes),
    );
    return value(
      await withEventLogWriter(
        { ...options, storeSetId: storeSetId ?? "not-initialized" },
        (writer) =>
          resumeInitializationUnderLease(sqlite, options, paths, queue, writer, storeSetId),
        io,
      ),
    );
  });
}
