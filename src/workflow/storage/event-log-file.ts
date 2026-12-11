import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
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
  readonly maxSegmentBytes: number;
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
  | "append_uncertain"
  | "sync_failed";

export interface EventLogWriter {
  /** Append one commit's exact bytes from trusted bounded preparation, using the caller's prior anchor. */
  appendPrepared(
    bytes: Uint8Array,
    expectedBase: EventLogAnchor | null,
  ): Promise<Result<EventLogAnchor, EventLogFileError>>;
}

export interface EventLogFileIo {
  write(file: FileHandle, bytes: Buffer, offset: number): Promise<number>;
  sync(file: FileHandle): Promise<void>;
  syncDirectory?(directory: FileHandle): Promise<void>;
}

const FILE_IO: EventLogFileIo = {
  async write(file, bytes, offset) {
    return (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;
  },
  sync: (file) => file.sync(),
};

interface AppendContext {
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
): readonly VerifiedEventCommit[] | undefined {
  const scan = scanEventLog(bytes, project);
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

async function checkNamedLog(context: AppendContext, file: FileHandle): Promise<BigIntStats> {
  await context.checkWriter();
  await checkDirectory(context.directory);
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
): Promise<Buffer> {
  const bytes = Buffer.alloc(Number(before.size));
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (bytesRead <= 0) throw new PathIdentityError();
    offset += bytesRead;
  }
  if (!sameSnapshot(before, await checkNamedLog(context, file))) throw new PathIdentityError();
  return bytes;
}

async function appendToDisk(
  context: AppendContext,
  bytes: Buffer,
  base: EventLogAnchor | null,
): Promise<Result<EventLogAnchor, EventLogFileError>> {
  const { options, path, io } = context;
  const commits = completeCommits(bytes, options.projectId);
  const next = commits?.[0];
  if (commits?.length !== 1 || !next) return err("invalid_commit");
  const initializing = next.events.some((event) => event.type === "store_set_initialized");
  if (base === null ? !matchesStoreSet(next, options.storeSetId) : initializing) {
    return err("store_set_mismatch");
  }
  if (base !== null) {
    if (!positiveSize(base.end)) return err("base_mismatch");
    if (base.end > options.maxSegmentBytes - bytes.length) return err("append_limit");
  }

  let file: FileHandle | undefined;
  const progress: { phase: "opening" | "reading" | "writing" | "syncing" } = { phase: "opening" };
  const append = async (): Promise<Result<EventLogAnchor, EventLogFileError>> => {
    await context.checkWriter();
    await checkDirectory(context.directory);
    const flags = constants.O_RDWR | constants.O_APPEND | GUARDED_OPEN;
    try {
      file = await open(path, flags);
    } catch (cause) {
      if (errCode(cause) !== "ENOENT") throw cause;
      if (base !== null) return err("base_mismatch");
      await context.checkWriter();
      await checkDirectory(context.directory);
      file = await open(path, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    }

    progress.phase = "reading";
    const before = await checkNamedLog(context, file);
    const end = base?.end ?? 0;
    if (before.size !== BigInt(end) || (base && fileIdentity(before) !== base.identity)) {
      return err("base_mismatch");
    }
    const prefix = await readSnapshot(context, file, before);
    const expected = Buffer.concat([prefix, bytes]);
    if (base !== null) {
      if (hash(prefix) !== base.sha256) return err("base_mismatch");
      const previous = completeCommits(prefix, options.projectId);
      if (!previous || previous.at(-1)?.id !== base.lastCommitId) return err("base_mismatch");
      if (!matchesStoreSet(previous[0], options.storeSetId)) return err("store_set_mismatch");
      const together = completeCommits(expected, options.projectId);
      if (together?.length !== previous.length + 1) return err("invalid_commit");
    }

    if (!sameSnapshot(before, await checkNamedLog(context, file))) return err("base_mismatch");
    progress.phase = "writing";
    const identity = fileIdentity(before);
    let offset = 0;
    while (offset < bytes.length) {
      const written = await io.write(file, bytes, offset);
      if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.length - offset) {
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
    return ok({ end: expected.length, lastCommitId: next.id, sha256: hash(persisted), identity });
  };

  let result: Result<EventLogAnchor, EventLogFileError>;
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
    options,
    directory: eventDirectory,
    path: join(events, "events-0001.jsonl"),
    checkWriter: lease.value.check,
    io,
  };
  let active = true;
  let needsRecovery = false;
  let inFlight: Promise<Result<EventLogAnchor, EventLogFileError>> | undefined;
  const writer: EventLogWriter = {
    appendPrepared(bytes, base) {
      if (!active) return Promise.resolve(err("writer_scope_ended"));
      if (inFlight) return Promise.resolve(err("append_busy"));
      if (needsRecovery) return Promise.resolve(err("writer_needs_recovery"));
      if (!positiveSize(bytes.byteLength) || bytes.byteLength > options.maxAppendBytes) {
        return Promise.resolve(err("append_limit"));
      }
      // Snapshot the caller's bytes and anchor before the first await.
      inFlight = appendToDisk(context, Buffer.from(bytes), base === null ? null : { ...base }).then(
        (result) => {
          if (!result.ok) {
            needsRecovery = result.error === "append_uncertain" || result.error === "sync_failed";
          }
          inFlight = undefined;
          return result;
        },
      );
      return inFlight;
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
