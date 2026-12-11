import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { errCode } from "../../shared/errors.js";
import { err, ok, type Result } from "../domain/index.js";

// Darwin's O_EXLOCK in sys/fcntl.h. Only the macOS entry uses this flag.
const DARWIN_EXLOCK = 0x20;
export const GUARDED_OPEN = constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface PhysicalDirectory {
  readonly path: string;
  readonly identity: string;
}

export class PathIdentityError extends Error {}

export function fileIdentity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export async function observeDirectory(path: string): Promise<PhysicalDirectory> {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || (await realpath(path)) !== path) throw new PathIdentityError();
  return { path, identity: fileIdentity(stat) };
}

export async function checkDirectory(directory: PhysicalDirectory): Promise<void> {
  if ((await observeDirectory(directory.path)).identity !== directory.identity) {
    throw new PathIdentityError();
  }
}

export async function namedRegularFile(path: string, handle: FileHandle): Promise<BigIntStats> {
  const file = await handle.stat({ bigint: true });
  const name = await lstat(path, { bigint: true });
  if (!file.isFile() || !name.isFile() || file.nlink !== 1n || name.nlink !== 1n) {
    throw new PathIdentityError();
  }
  if (
    fileIdentity(file) !== fileIdentity(name) ||
    file.size !== name.size ||
    file.mtimeNs !== name.mtimeNs ||
    file.ctimeNs !== name.ctimeNs
  )
    throw new PathIdentityError();
  return file;
}

interface StoreWriterLease {
  check(): Promise<void>;
  close(): Promise<void>;
}

type AcquireError = "unsupported_platform" | "writer_busy" | "writer_open_failed" | "unsafe_path";

/** Hold a kernel lock on the existing local runtime directory's lock inode. */
export async function acquireStoreWriterLease(
  directory: PhysicalDirectory,
  path: string,
): Promise<Result<StoreWriterLease, AcquireError>> {
  if (process.platform !== "darwin") return err("unsupported_platform");

  let file: FileHandle;
  try {
    await checkDirectory(directory);
    file = await open(
      path,
      constants.O_RDWR | constants.O_CREAT | GUARDED_OPEN | DARWIN_EXLOCK,
      0o600,
    );
  } catch (cause) {
    const code = errCode(cause);
    if (code === "EAGAIN" || code === "EWOULDBLOCK") return err("writer_busy");
    if (cause instanceof PathIdentityError || code === "ELOOP") return err("unsafe_path");
    return err("writer_open_failed");
  }

  const check = async () => {
    await checkDirectory(directory);
    await namedRegularFile(path, file);
  };
  try {
    await check();
  } catch {
    try {
      await file.close();
    } catch {
      console.warn("workflow_writer_acquire_cleanup_failed");
    }
    return err("unsafe_path");
  }
  return ok({ check, close: () => file.close() });
}
