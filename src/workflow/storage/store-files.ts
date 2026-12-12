import { constants as bufferConstants } from "node:buffer";
import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { errCode } from "../../shared/errors.js";
import { isSafeSegment, projectPaths, vaultPaths } from "../../shared/paths.js";
import { err, ok, parseProjectId, type Result } from "../domain/index.js";
import { openWorkflowDatabase, type SqliteModule } from "../sqlite.js";
import type { EventLogFileError, EventLogWriterOptions } from "./event-log-file.js";
import type { EventLogError, EventWriteLimits } from "./event-log.js";
import { StoreInitializationDbError } from "./store-db-error.js";
import type { InitializationLogFailure } from "./store-init-sqlite.js";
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
  /** The runtime owns manifest inspection. Local first-use fixtures have no set operation. */
  readonly setOperation?: "clear" | "incomplete";
};

export type StoreInitializationError =
  | EventLogError
  | EventLogFileError
  | InitializationLogFailure
  | StoreInitializationDbError["code"]
  | "already_exists"
  | "migration_failed"
  | "invalid_submission"
  | "invalid_work_state"
  | "stale_work_base"
  | "store_not_initialized"
  | "pending_commit"
  | "control_queue_required"
  | "log_write_hold_unconfirmed"
  | "log_flush_hold_unconfirmed"
  | "startup_required"
  | "set_operation_pending"
  | "unsupported_work_commit"
  | "store_set_diverged"
  | "sqlite_open_failed"
  | "sqlite_close_failed";

export class InitializationError extends Error {
  constructor(readonly code: StoreInitializationError) {
    super(code);
  }
}

export function fail(code: StoreInitializationError): never {
  throw new InitializationError(code);
}

export function value<T>(result: Result<T, StoreInitializationError>): T {
  if (!result.ok) fail(result.error);
  return result.value;
}

export async function run<T>(
  action: () => Promise<T>,
  fallback: StoreInitializationError = "invalid_initialization_state",
): Promise<Result<T, StoreInitializationError>> {
  try {
    return ok(await action());
  } catch (cause) {
    if (cause instanceof InitializationError || cause instanceof StoreInitializationDbError) {
      return err(cause.code);
    }
    if (cause instanceof PathIdentityError) return err("unsafe_path");
    return err(fallback);
  }
}

export interface InitializationPaths {
  readonly directory: PhysicalDirectory;
  readonly queue: string;
  readonly projection: string;
}

export async function observePaths(
  options: StoreInitializationOptions,
): Promise<InitializationPaths> {
  if (process.platform !== "darwin") fail("unsupported_platform");
  if (options.setOperation !== undefined && options.setOperation !== "clear")
    fail("set_operation_pending");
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

export interface DatabaseFile {
  readonly path: string;
  readonly identity: string | null;
}

/** A reader may pin existing WAL files. A writer may legitimately create or replace them. */
export interface DatabaseObservation extends DatabaseFile {
  readonly wal: string | null;
  readonly shm: string | null;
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

export async function inspectDatabase(
  paths: InitializationPaths,
  path: string,
): Promise<DatabaseFile> {
  const { identity } = await observeDatabase(paths, path);
  return { path, identity };
}

export async function observeDatabase(
  paths: InitializationPaths,
  path: string,
): Promise<DatabaseObservation> {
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
    return { path, identity, wal, shm };
  } catch {
    return fail("unsafe_path");
  }
}

export async function checkDatabase(
  paths: InitializationPaths,
  expected: DatabaseFile,
): Promise<void> {
  const actual = await inspectDatabase(paths, expected.path);
  if (actual.identity !== expected.identity) fail("unsafe_path");
}

export async function createDatabase(
  paths: InitializationPaths,
  path: string,
): Promise<DatabaseFile> {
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

// Only connections opened for this runtime's named queue may authorize log changes.
// A DatabaseSync location alone can still name a file that was replaced after open.
const activeQueues = new WeakMap<DatabaseSync, DatabaseFile>();

export function activeQueueMatches(db: DatabaseSync, path: string): boolean {
  const expected = activeQueues.get(db);
  if (!expected || expected.path !== path || db.location("main") !== path) return false;
  const stat = lstatSync(path, { bigint: true });
  return (
    stat.isFile() &&
    stat.nlink === 1n &&
    fileIdentity(stat) === expected.identity &&
    realpathSync.native(path) === path
  );
}

export async function withDatabase<T>(
  sqlite: SqliteModule,
  paths: InitializationPaths,
  expected: DatabaseFile,
  readOnly: boolean,
  work: (db: DatabaseSync, check: () => Promise<void>) => T | Promise<T>,
  beforeClose?: () => Promise<void>,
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
    if (!readOnly && file.path === paths.queue) {
      activeQueues.set(db, { path: file.path, identity: file.identity });
    }
    const result = await work(db, check);
    await check();
    if (beforeClose) await beforeClose();
    succeeded = true;
    return result;
  } finally {
    activeQueues.delete(db);
    try {
      db.close();
    } catch {
      console.warn("workflow_initialization_sqlite_close_failed");
      if (succeeded) fail("sqlite_close_failed");
    }
  }
}
