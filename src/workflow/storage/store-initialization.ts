import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { errCode } from "../../shared/errors.js";
import { isSafeSegment, projectPaths, vaultPaths } from "../../shared/paths.js";
import { err, ok, parseEntityId, parseProjectId, type Result } from "../domain/index.js";
import { openWorkflowDatabase, type SqliteModule } from "../sqlite.js";
import {
  withEventLogWriter,
  type EventLogAnchor,
  type EventLogFileError,
  type EventLogFileIo,
  type EventLogWriter,
  type EventLogWriterOptions,
} from "./event-log-file.js";
import {
  prepareEventCommit,
  scanEventLog,
  type EventLogError,
  type EventWriteLimits,
} from "./event-log.js";
import {
  applyInitializationProjection,
  beginInitialization,
  configureInitializationDb,
  confirmInitialization,
  initializeProjectionSchema,
  markInitializationLogFailure,
  readInitializationProjection,
  readInitializationQueue,
  StoreInitializationDbError,
  type InitialStoreIntent,
  type InitializationLogFailure,
  type InitializationProjectionState,
  type InitializationQueueState,
} from "./store-init-sqlite.js";
import {
  checkDirectory,
  fileIdentity,
  GUARDED_OPEN,
  namedRegularFile,
  observeDirectory,
  PathIdentityError,
  type PhysicalDirectory,
} from "./store-writer-lease.js";

export type StoreInitializationOptions = Omit<EventLogWriterOptions, "storeSetId"> & {
  readonly writeLimits: EventWriteLimits;
};

export type StoreInitializationResult =
  | { readonly kind: "absent" }
  | (Omit<InitialStoreIntent, "bytes" | "commitId"> & {
      readonly kind: "initialized" | "already_initialized";
      readonly anchor: EventLogAnchor;
    });

export type StoreInitializationError =
  | EventLogError
  | EventLogFileError
  | InitializationLogFailure
  | StoreInitializationDbError["code"]
  | "already_exists"
  | "store_set_diverged"
  | "sqlite_open_failed"
  | "sqlite_close_failed";

class InitializationError extends Error {
  constructor(readonly code: StoreInitializationError) {
    super(code);
  }
}

function fail(code: StoreInitializationError): never {
  throw new InitializationError(code);
}

function value<T>(result: Result<T, StoreInitializationError>): T {
  if (!result.ok) fail(result.error);
  return result.value;
}

async function run(
  action: () => Promise<StoreInitializationResult>,
): Promise<Result<StoreInitializationResult, StoreInitializationError>> {
  try {
    return ok(await action());
  } catch (cause) {
    if (cause instanceof InitializationError || cause instanceof StoreInitializationDbError) {
      return err(cause.code);
    }
    if (cause instanceof PathIdentityError) return err("unsafe_path");
    return err("invalid_initialization_state");
  }
}

interface InitializationPaths {
  readonly directory: PhysicalDirectory;
  readonly queue: string;
  readonly projection: string;
}

async function observePaths(options: StoreInitializationOptions): Promise<InitializationPaths> {
  if (process.platform !== "darwin") fail("unsupported_platform");
  if (
    typeof options.configRoot !== "string" ||
    !isAbsolute(options.configRoot) ||
    typeof options.vaultRoot !== "string" ||
    !isAbsolute(options.vaultRoot) ||
    typeof options.projectSlug !== "string" ||
    !isSafeSegment(options.projectSlug) ||
    !parseProjectId(options.projectId).ok ||
    !Number.isSafeInteger(options.maxAppendBytes) ||
    !Number.isSafeInteger(options.maxSegmentBytes) ||
    options.maxAppendBytes <= 0 ||
    options.maxAppendBytes > options.maxSegmentBytes ||
    options.maxSegmentBytes > bufferConstants.MAX_LENGTH
  ) {
    fail("invalid_options");
  }
  const runtime = join(
    projectPaths(resolve(options.configRoot), options.projectSlug).runtimeDir,
    "workflow",
  );
  const eventDir = join(
    vaultPaths(resolve(options.vaultRoot), options.projectSlug).projectDir,
    "workflow",
    "events",
  );
  try {
    const directory = await observeDirectory(runtime);
    await observeDirectory(eventDir);
    return {
      directory,
      queue: join(runtime, "queue.sqlite"),
      projection: join(runtime, "projection.sqlite"),
    };
  } catch {
    return fail("unsafe_path");
  }
}

interface DatabaseFile {
  readonly path: string;
  readonly identity: string | null;
}

async function regularIdentity(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) fail("unsafe_path");
    return fileIdentity(stat);
  } catch (cause) {
    if (errCode(cause) === "ENOENT") return null;
    return fail("unsafe_path");
  }
}

async function inspectDatabase(paths: InitializationPaths, path: string): Promise<DatabaseFile> {
  try {
    await checkDirectory(paths.directory);
    const identity = await regularIdentity(path);
    const wal = await regularIdentity(path + "-wal");
    const shm = await regularIdentity(path + "-shm");
    const journal = await regularIdentity(path + "-journal");
    if (
      (identity === null && (wal !== null || journal !== null)) ||
      (shm !== null && wal === null)
    ) {
      fail("unsafe_path");
    }
    await checkDirectory(paths.directory);
    if (identity !== (await regularIdentity(path))) fail("unsafe_path");
    return { path, identity };
  } catch {
    return fail("unsafe_path");
  }
}

async function checkDatabase(paths: InitializationPaths, expected: DatabaseFile): Promise<void> {
  const actual = await inspectDatabase(paths, expected.path);
  if (actual.identity !== expected.identity) fail("unsafe_path");
}

async function createDatabase(paths: InitializationPaths, path: string): Promise<DatabaseFile> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | GUARDED_OPEN;
  const handle = await open(path, flags, 0o600).catch(() => fail("sqlite_open_failed"));
  let checked = false;
  try {
    await checkDirectory(paths.directory);
    const stat = await namedRegularFile(path, handle);
    const file = { path, identity: fileIdentity(stat) };
    await checkDatabase(paths, file);
    checked = true;
    return file;
  } finally {
    try {
      await handle.close();
    } catch {
      console.warn("workflow_initialization_file_close_failed");
      if (checked) fail("sqlite_close_failed");
    }
  }
}

async function withDatabase<T>(
  sqlite: SqliteModule,
  paths: InitializationPaths,
  expected: DatabaseFile,
  readOnly: boolean,
  work: (db: DatabaseSync, check: () => Promise<void>) => T | Promise<T>,
): Promise<T> {
  await checkDatabase(paths, expected);
  const file =
    expected.identity === null && !readOnly ? await createDatabase(paths, expected.path) : expected;
  let db: DatabaseSync;
  try {
    db = openWorkflowDatabase(sqlite, file.path, { readOnly });
  } catch {
    return fail("sqlite_open_failed");
  }
  const check = () => checkDatabase(paths, file);
  let succeeded = false;
  try {
    await check();
    const result = await work(db, check);
    await check();
    succeeded = true;
    return result;
  } finally {
    try {
      db.close();
    } catch {
      console.warn("workflow_initialization_sqlite_close_failed");
      if (succeeded) fail("sqlite_close_failed");
    }
  }
}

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
    : withDatabase(sqlite, paths, file, true, readInitializationProjection);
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

function verifyAnchor(bytes: Buffer, identity: string, anchor: EventLogAnchor): void {
  if (
    bytes.length !== anchor.end ||
    identity !== anchor.identity ||
    createHash("sha256").update(bytes).digest("hex") !== anchor.sha256
  ) {
    fail("store_set_diverged");
  }
}

type ObservedLog = { readonly identity: string; readonly bytes: Buffer } | null;

async function verifyUnchangedLog(writer: EventLogWriter, expected: ObservedLog): Promise<void> {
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
    checkProjection(readInitializationProjection(db), intent, false);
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
  return run(async () => {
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

/** Resolve only the original first intent after inspecting the named log under the writer lease. */
export async function resumeStoreSetInitialization(
  sqlite: SqliteModule,
  input: StoreInitializationOptions,
  io?: EventLogFileIo,
): Promise<Result<StoreInitializationResult, StoreInitializationError>> {
  return run(async () => {
    const options = { ...input };
    const paths = await observePaths(options);
    const queueFile = await inspectDatabase(paths, paths.queue);
    const discovered = await readQueue(sqlite, paths, queueFile, options.maxSegmentBytes);
    const storeSetId = queueStoreSet(discovered);
    return value(
      await withEventLogWriter(
        {
          ...options,
          storeSetId: storeSetId ?? "not-initialized",
        },
        async (writer) => {
          await checkDatabase(paths, queueFile);
          const queue = await readQueue(sqlite, paths, queueFile, options.maxSegmentBytes);
          if (queueStoreSet(queue) !== storeSetId) fail("store_set_diverged");
          if (queue.kind === "pending" && queue.failure !== null) fail(queue.failure);
          const log = value(await writer.inspectFirstSegment());
          if (queue.kind === "empty") {
            const projection = await inspectDatabase(paths, paths.projection);
            if (
              log !== null ||
              (await readProjection(sqlite, paths, projection)).kind !== "empty"
            ) {
              fail("store_set_diverged");
            }
            return { kind: "absent" } as const;
          }

          if (queue.kind === "applied") {
            if (queue.projectId !== options.projectId || !log) fail("store_set_diverged");
            verifyAnchor(log.bytes, log.identity, queue.anchor);
            const intent = decodeIntent(log.bytes, options.projectId, "store_set_diverged");
            if (
              intent.storeSetId !== queue.storeSetId ||
              intent.eventId !== queue.eventId ||
              intent.commitId !== queue.anchor.lastCommitId
            ) {
              fail("store_set_diverged");
            }
            const projection = await inspectDatabase(paths, paths.projection);
            checkProjection(await readProjection(sqlite, paths, projection), intent, true);
            await checkDatabase(paths, queueFile);
            await verifyWrittenLog(writer, intent, queue.anchor);
            return completed("already_initialized", intent, queue.anchor);
          }

          const { intent } = queue;
          if (
            intent.projectId !== options.projectId ||
            (log !== null && !log.bytes.equals(intent.bytes.subarray(0, log.bytes.length)))
          ) {
            fail("store_set_diverged");
          }
          const projection = await inspectDatabase(paths, paths.projection);
          checkProjection(await readProjection(sqlite, paths, projection), intent, false);
          await verifyUnchangedLog(writer, log);
          return withDatabase(sqlite, paths, queueFile, false, async (db, check) => {
            checkPending(db, intent);
            await check();
            await verifyUnchangedLog(writer, log);
            configureInitializationDb(db, "queue");
            return finishInitialization(
              { sqlite, paths, writer, intent, projection, observedLog: log },
              db,
              check,
              false,
            );
          });
        },
        io,
      ),
    );
  });
}
