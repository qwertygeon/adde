import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { intentReadLimit, checkQueuedAppend } from "./work-intent.js";
import { errCode } from "../../shared/errors.js";
import { isSafeSegment, projectPaths, vaultPaths } from "../../shared/paths.js";
import {
  err,
  ok,
  parseProjectId,
  type CommitId,
  type ProjectId,
  type Result,
} from "../domain/index.js";
import { isNotionCreation, type EventReadMode } from "./event-codec.js";
import { scanEventLog, type VerifiedEventCommit } from "./event-log.js";
import {
  acquireStoreWriterLease,
  checkDirectory,
  fileIdentity,
  GUARDED_OPEN,
  namedRegularFile,
  observeDirectory,
  PathIdentityError,
  type PhysicalDirectory,
} from "./store-writer-lease.js";

export interface EventLogWriterOptions {
  readonly configRoot: string;
  readonly vaultRoot: string;
  readonly projectSlug: string;
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  /** Capacity for new log bytes. Older callers also use it as their read budget. */
  readonly maxSegmentBytes: number;
  /** Separate read bound for each of the physical segment and the queue's prepared bytes. */
  readonly maxReadSegmentBytes?: number;
  readonly maxAppendBytes: number;
}

/** Physical observation of one file after append and sync. The queue still owns confirmation. */
export interface EventLogAnchor {
  readonly end: number;
  readonly lastCommitId: CommitId;
  readonly sha256: string;
  readonly identity: string;
}

export type EventLogFileError =
  | "invalid_options"
  | "unsupported_platform"
  | "unsafe_path"
  | "writer_busy"
  | "writer_open_failed"
  | "writer_close_failed"
  | "append_busy"
  | "writer_scope_ended"
  | "writer_needs_recovery"
  | "append_limit"
  | "invalid_commit"
  | "store_set_mismatch"
  | "base_mismatch"
  | "log_open_failed"
  | "log_read_failed"
  | "queue_read_failed"
  | "append_uncertain"
  | "sync_failed";

interface FirstSegment {
  readonly bytes: Buffer;
  readonly identity: string;
}

/** Recovery describes the log disposition. The queue still owns the intent and confirmation. */
export interface OrdinaryCommitRecovery {
  readonly kind: "discarded" | "completed";
  readonly anchor: EventLogAnchor;
}

export interface EventLogWriter {
  /** Read the named segment under this lease, including any interrupted line. */
  inspectFirstSegment(): Promise<Result<FirstSegment | null, EventLogFileError>>;
  /** Read at most the requested confirmed range, without using the tail or priming an append. */
  inspectPrefix(end: number): Promise<Result<FirstSegment | null, EventLogFileError>>;
  /** Recheck the lease and canonical event directory before another store changes. */
  checkScope(): Promise<Result<void, EventLogFileError>>;
  /** Append one commit's exact bytes from trusted bounded preparation, using the caller's prior anchor. */
  appendPrepared(
    bytes: Uint8Array,
    expectedBase: EventLogAnchor | null,
    controlQueue?: DatabaseSync,
  ): Promise<Result<EventLogAnchor, EventLogFileError>>;
  /** Complete and flush only the exact prefix of the trusted, persisted first intent. */
  completeInitialization(bytes: Uint8Array): Promise<Result<EventLogAnchor, EventLogFileError>>;
  /** Resolve only the verified ordinary intent tail after the caller's confirmed queue anchor. */
  recoverOrdinaryCommit(
    bytes: Uint8Array,
    expectedBase: EventLogAnchor,
    controlQueue?: DatabaseSync,
  ): Promise<Result<OrdinaryCommitRecovery, EventLogFileError>>;
}

export interface EventLogFileIo {
  write(file: FileHandle, bytes: Buffer, offset: number): Promise<number>;
  sync(file: FileHandle): Promise<void>;
  truncate?(file: FileHandle, end: number): Promise<void>;
  syncDirectory?(directory: FileHandle): Promise<void>;
}

const FILE_IO: EventLogFileIo = {
  async write(file, bytes, offset) {
    return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
  },
  sync: (file) => file.sync(),
};

interface AppendContext {
  readonly queuePath: string;
  readonly options: EventLogWriterOptions;
  readonly directory: PhysicalDirectory;
  readonly path: string;
  readonly checkWriter: () => Promise<void>;
  readonly io: EventLogFileIo;
}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function positiveSize(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= bufferConstants.MAX_LENGTH;
}

function completeCommits(
  bytes: Buffer,
  project: ProjectId,
  mode: EventReadMode,
): readonly VerifiedEventCommit[] | undefined {
  const scan = scanEventLog(bytes, project, mode);
  if (scan.issue === null && scan.interruptedLine === null && scan.verifiedEnd === bytes.length) {
    return scan.commits;
  }
}

function matchesStoreSet(commit: VerifiedEventCommit | undefined, storeSetId: string): boolean {
  const event = commit?.events[0];
  return (
    commit?.events.length === 1 &&
    event?.type === "store_set_initialized" &&
    event.payload.storeSetId === storeSetId
  );
}

function sameSnapshot(before: BigIntStats, after: BigIntStats): boolean {
  return (
    fileIdentity(before) === fileIdentity(after) &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

async function checkScopePaths(context: AppendContext): Promise<void> {
  await context.checkWriter();
  await checkDirectory(context.directory);
}

async function checkNamedLog(context: AppendContext, file: FileHandle): Promise<BigIntStats> {
  await checkScopePaths(context);
  return namedRegularFile(context.path, file);
}

async function syncEventDirectory({ directory, io }: AppendContext): Promise<void> {
  await checkDirectory(directory);
  const file = await open(
    directory.path,
    constants.O_RDONLY | constants.O_DIRECTORY | GUARDED_OPEN,
  );
  let closeFailed = false;
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isDirectory() || fileIdentity(stat) !== directory.identity) {
      throw new PathIdentityError();
    }
    await checkDirectory(directory);
    if (io.syncDirectory) await io.syncDirectory(file);
    else await file.sync();
    await checkDirectory(directory);
  } finally {
    try {
      await file.close();
    } catch {
      console.warn("workflow_event_directory_close_failed");
      closeFailed = true;
    }
  }
  if (closeFailed) throw new Error("workflow_event_directory_close_failed");
}

async function readSnapshot(
  context: AppendContext,
  file: FileHandle,
  before: BigIntStats,
  end = Number(before.size),
): Promise<Buffer> {
  const bytes = Buffer.alloc(end);
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (bytesRead <= 0) throw new PathIdentityError();
    offset += bytesRead;
  }
  if (!sameSnapshot(before, await checkNamedLog(context, file))) throw new PathIdentityError();
  return bytes;
}

async function inspectFirstSegment(
  context: AppendContext,
  end?: number,
): Promise<Result<FirstSegment | null, EventLogFileError>> {
  const { options, path } = context;
  let file: FileHandle;
  try {
    await checkScopePaths(context);
  } catch {
    return err("unsafe_path");
  }
  try {
    file = await open(path, constants.O_RDONLY | GUARDED_OPEN);
  } catch (cause) {
    if (errCode(cause) === "ELOOP") return err("unsafe_path");
    if (errCode(cause) !== "ENOENT") return err("log_open_failed");
    try {
      await lstat(path);
      return err("base_mismatch");
    } catch (secondCause) {
      if (errCode(secondCause) !== "ENOENT") return err("log_open_failed");
    }
    try {
      await checkScopePaths(context);
      return ok(null);
    } catch {
      return err("unsafe_path");
    }
  }

  let result: Result<FirstSegment, EventLogFileError>;
  try {
    const before = await checkNamedLog(context, file);
    if (end !== undefined && (!positiveSize(end) || BigInt(end) > before.size))
      result = err("base_mismatch");
    else if ((end ?? before.size) > (options.maxReadSegmentBytes ?? options.maxSegmentBytes))
      result = err("append_limit");
    else
      result = ok({
        bytes: await readSnapshot(context, file, before, end),
        identity: fileIdentity(before),
      });
  } catch (cause) {
    result = err(cause instanceof PathIdentityError ? "unsafe_path" : "log_read_failed");
  }
  try {
    await file.close();
  } catch {
    console.warn("workflow_event_log_close_failed");
    if (result.ok) return err("log_read_failed");
  }
  return result;
}

type AppendTarget =
  | { readonly kind: "append"; readonly base: EventLogAnchor | null }
  | { readonly kind: "completeInitialization" }
  | { readonly kind: "recoverOrdinary"; readonly base: EventLogAnchor };

function readMode(
  queue?: DatabaseSync,
): Result<EventReadMode, "invalid_commit" | "queue_read_failed"> {
  if (!queue) return ok("ordinary");
  // Select the syntax for the initial scan. Before changing the file,
  // checkQueuedAppend also verifies the store, the format and the exact intent.
  try {
    const version = queue.prepare("PRAGMA main.user_version").get()?.["user_version"];
    if (version === 2 || version === 2n) return ok("ordinary");
    if (version === 3 || version === 3n) return ok("with_cancellations");
    if (version === 4 || version === 4n) return ok("with_refusals");
    return err("invalid_commit");
  } catch {
    return err("queue_read_failed");
  }
}

async function appendToDisk(
  context: AppendContext,
  bytes: Buffer,
  target: AppendTarget,
  inspectedIdentity: string | null | undefined,
  controlQueue?: DatabaseSync,
): Promise<Result<OrdinaryCommitRecovery, EventLogFileError>> {
  const { options, path, io } = context;
  const completing = target.kind === "completeInitialization";
  const recovering = target.kind === "recoverOrdinary";
  const base = completing ? null : target.base;
  const format = readMode(controlQueue);
  if (!format.ok) return format;
  const mode = format.value;
  if (controlQueue !== undefined && !base) return err("invalid_commit");
  const commits = completeCommits(bytes, options.projectId, mode);
  const next = commits?.[0];
  if (commits?.length !== 1 || !next) return err("invalid_commit");
  if (!controlQueue && next.events.some(isNotionCreation)) return err("invalid_commit");
  const initializing = next.events.some((event) => event.type === "store_set_initialized");
  if (base === null ? !matchesStoreSet(next, options.storeSetId) : initializing) {
    return err("store_set_mismatch");
  }
  if (base !== null) {
    if (!positiveSize(base.end)) return err("base_mismatch");
    const limit = recovering
      ? intentReadLimit(options, base.end)
      : options.maxSegmentBytes - base.end;
    if (bytes.length > limit) return err("append_limit");
  }

  let file: FileHandle | undefined;
  const progress: { phase: "opening" | "reading" | "writing" | "syncing" } = { phase: "opening" };
  const append = async (): Promise<Result<OrdinaryCommitRecovery, EventLogFileError>> => {
    await checkScopePaths(context);
    const flags = constants.O_RDWR | constants.O_APPEND | GUARDED_OPEN;
    let created = false;
    try {
      file = await open(path, flags);
    } catch (cause) {
      if (errCode(cause) !== "ENOENT") throw cause;
      if (base !== null || typeof inspectedIdentity === "string") return err("base_mismatch");
      await checkScopePaths(context);
      file = await open(path, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      created = true;
    }

    progress.phase = "reading";
    const before = await checkNamedLog(context, file);
    const identity = fileIdentity(before);
    const expectedIdentity = base === null ? inspectedIdentity : base.identity;
    if (!created && expectedIdentity !== undefined && identity !== expectedIdentity) {
      return err("base_mismatch");
    }
    const baseEnd = base?.end ?? 0;
    const maxTail = completing || recovering ? bytes.length : 0;
    if (before.size < BigInt(baseEnd) || before.size > BigInt(baseEnd + maxTail)) {
      return err("base_mismatch");
    }
    if (before.size > BigInt(options.maxReadSegmentBytes ?? options.maxSegmentBytes))
      return err("append_limit");
    const observedBytes = await readSnapshot(context, file, before);
    const prefix = observedBytes.subarray(0, baseEnd);
    const tail = observedBytes.subarray(baseEnd);
    if (!tail.equals(bytes.subarray(0, tail.length))) return err("base_mismatch");
    const combined = base === null ? bytes : Buffer.concat([prefix, bytes]);
    if (base !== null) {
      if (hash(prefix) !== base.sha256) return err("base_mismatch");
      const previous = completeCommits(prefix, options.projectId, mode);
      if (!previous || previous.at(-1)?.id !== base.lastCommitId) return err("base_mismatch");
      if (!matchesStoreSet(previous[0], options.storeSetId)) return err("store_set_mismatch");
      const together = completeCommits(combined, options.projectId, mode);
      if (together?.length !== previous.length + 1) return err("invalid_commit");
    }

    // An ordinary intent with no complete event never took effect. Initialization always completes.
    const retainedTail = recovering ? tail.lastIndexOf(0x0a) + 1 : tail.length;
    const discarded = recovering && retainedTail === 0;
    const end = baseEnd + retainedTail;
    const expected = discarded ? prefix : combined;
    const remaining = bytes.subarray(discarded ? bytes.length : retainedTail);
    // Finishing or discarding an observed line needs no new space. A multi-line recovery
    // that must append missing events still has to fit the configured write capacity.
    if (remaining.length > 0 && end > options.maxSegmentBytes - remaining.length)
      return err("append_limit");

    if (!sameSnapshot(before, await checkNamedLog(context, file))) return err("base_mismatch");
    if (controlQueue !== undefined) {
      if (!base) return err("invalid_commit");
      const allowed = checkQueuedAppend(
        controlQueue,
        context.queuePath,
        options,
        base,
        prefix,
        bytes,
      );
      if (!allowed.ok) return allowed;
    }
    progress.phase = "writing";
    if (retainedTail < tail.length) {
      if (io.truncate) await io.truncate(file, end);
      else await file.truncate(end);
      const observed = await checkNamedLog(context, file);
      if (fileIdentity(observed) !== identity || observed.size !== BigInt(end)) {
        return err("append_uncertain");
      }
    }
    let offset = 0;
    while (offset < remaining.length) {
      const written = await io.write(file, remaining, offset);
      if (!Number.isSafeInteger(written) || written <= 0 || written > remaining.length - offset) {
        return err("append_uncertain");
      }
      offset += written;
      const observed = await checkNamedLog(context, file);
      if (fileIdentity(observed) !== identity || observed.size !== BigInt(end + offset)) {
        return err("append_uncertain");
      }
    }

    progress.phase = "syncing";
    await io.sync(file);
    if (base === null) await syncEventDirectory(context);
    progress.phase = "writing";
    const after = await checkNamedLog(context, file);
    if (fileIdentity(after) !== identity || after.size !== BigInt(expected.length)) {
      return err("append_uncertain");
    }
    const persisted = await readSnapshot(context, file, after);
    if (!persisted.equals(expected)) return err("append_uncertain");
    if (discarded && base !== null) return ok({ kind: "discarded", anchor: base });
    return ok({
      kind: "completed",
      anchor: { end: expected.length, lastCommitId: next.id, sha256: hash(persisted), identity },
    });
  };

  let result: Result<OrdinaryCommitRecovery, EventLogFileError>;
  try {
    result = await append();
  } catch (cause) {
    if (progress.phase === "syncing") result = err("sync_failed");
    else if (progress.phase === "writing") result = err("append_uncertain");
    else if (cause instanceof PathIdentityError || errCode(cause) === "ELOOP") {
      result = err("unsafe_path");
    } else {
      result = err(progress.phase === "opening" ? "log_open_failed" : "log_read_failed");
    }
  }

  try {
    await file?.close();
  } catch {
    console.warn("workflow_event_log_close_failed");
    if (result.ok) return err("append_uncertain");
  }
  return result;
}

/** Run one local writer scope with existing canonical directories and an OS-held runtime lock. */
export async function withEventLogWriter<T>(
  input: EventLogWriterOptions,
  use: (writer: EventLogWriter) => T | Promise<T>,
  io: EventLogFileIo = FILE_IO,
): Promise<Result<T, EventLogFileError>> {
  if (process.platform !== "darwin") return err("unsupported_platform");
  const options = { ...input };
  if (
    !isAbsolute(options.configRoot) ||
    !isAbsolute(options.vaultRoot) ||
    !isSafeSegment(options.projectSlug) ||
    typeof options.projectId !== "string" ||
    !parseProjectId(options.projectId).ok ||
    typeof options.storeSetId !== "string" ||
    options.storeSetId.length === 0 ||
    !positiveSize(options.maxSegmentBytes) ||
    (options.maxReadSegmentBytes !== undefined &&
      (!positiveSize(options.maxReadSegmentBytes) ||
        options.maxReadSegmentBytes < options.maxSegmentBytes)) ||
    !positiveSize(options.maxAppendBytes) ||
    options.maxAppendBytes > options.maxSegmentBytes
  ) {
    return err("invalid_options");
  }

  const runtime = join(
    projectPaths(resolve(options.configRoot), options.projectSlug).runtimeDir,
    "workflow",
  );
  const events = join(
    vaultPaths(resolve(options.vaultRoot), options.projectSlug).projectDir,
    "workflow",
    "events",
  );
  let runtimeDirectory: PhysicalDirectory;
  let eventDirectory: PhysicalDirectory;
  try {
    runtimeDirectory = await observeDirectory(runtime);
    eventDirectory = await observeDirectory(events);
  } catch {
    return err("unsafe_path");
  }

  const lease = await acquireStoreWriterLease(runtimeDirectory, join(runtime, "writer.lock"));
  if (!lease.ok) return lease;
  const context: AppendContext = {
    queuePath: join(runtime, "queue.sqlite"),
    options,
    directory: eventDirectory,
    path: join(events, "events-0001.jsonl"),
    checkWriter: lease.value.check,
    io,
  };
  let active = true;
  let needsRecovery = false;
  let inFlight: Promise<unknown> | undefined;
  let inspectedIdentity: string | null | undefined;

  function runOperation<T>(
    operation: () => Result<T, EventLogFileError> | Promise<Result<T, EventLogFileError>>,
    writing = false,
  ): Promise<Result<T, EventLogFileError>> {
    if (!active) return Promise.resolve(err("writer_scope_ended"));
    if (inFlight) return Promise.resolve(err("append_busy"));
    if (writing && needsRecovery) return Promise.resolve(err("writer_needs_recovery"));
    const result = operation();
    if (!(result instanceof Promise)) return Promise.resolve(result);
    const pending = result.finally(() => {
      inFlight = undefined;
    });
    inFlight = pending;
    return pending;
  }

  function prepareWrite(
    bytes: Uint8Array,
    target: AppendTarget,
    controlQueue?: DatabaseSync,
  ): Promise<Result<OrdinaryCommitRecovery, EventLogFileError>> {
    return runOperation(() => {
      const recovering = target.kind !== "append";
      // Snapshot the caller's bytes and anchor before the first await.
      const snapshot =
        target.kind === "completeInitialization" || target.base === null
          ? target
          : { ...target, base: { ...target.base } };
      let limit = recovering ? options.maxSegmentBytes : options.maxAppendBytes;
      if (snapshot.kind === "recoverOrdinary") {
        if (!positiveSize(snapshot.base.end)) {
          needsRecovery = true;
          return err("base_mismatch");
        }
        limit = intentReadLimit(options, snapshot.base.end);
      }
      if (!positiveSize(bytes.byteLength) || bytes.byteLength > limit) {
        if (recovering) needsRecovery = true;
        return err("append_limit");
      }
      return appendToDisk(
        context,
        Buffer.from(bytes),
        snapshot,
        inspectedIdentity,
        controlQueue,
      ).then((result) => {
        if (!result.ok) {
          needsRecovery =
            recovering || result.error === "append_uncertain" || result.error === "sync_failed";
        }
        return result;
      });
    }, true);
  }

  const writer: EventLogWriter = {
    inspectFirstSegment: () =>
      runOperation(async () => {
        const result = await inspectFirstSegment(context);
        if (result.ok) inspectedIdentity = result.value?.identity ?? null;
        return result;
      }),
    inspectPrefix: (end) => runOperation(() => inspectFirstSegment(context, end)),
    checkScope: () =>
      runOperation(async () => {
        try {
          await checkScopePaths(context);
          return ok(undefined);
        } catch {
          return err("unsafe_path");
        }
      }),
    async appendPrepared(bytes, base, controlQueue) {
      const result = await prepareWrite(bytes, { kind: "append", base }, controlQueue);
      return result.ok ? ok(result.value.anchor) : result;
    },
    async completeInitialization(bytes) {
      const result = await prepareWrite(bytes, { kind: "completeInitialization" });
      return result.ok ? ok(result.value.anchor) : result;
    },
    recoverOrdinaryCommit(bytes, base, controlQueue) {
      return prepareWrite(bytes, { kind: "recoverOrdinary", base }, controlQueue);
    },
  };

  let closeFailed = false;
  let value: T;
  try {
    value = await use(writer);
  } finally {
    active = false;
    try {
      await inFlight;
    } finally {
      try {
        await lease.value.close();
      } catch {
        console.warn("workflow_writer_lease_close_failed");
        closeFailed = true;
      }
    }
  }
  return closeFailed ? err("writer_close_failed") : ok(value);
}
