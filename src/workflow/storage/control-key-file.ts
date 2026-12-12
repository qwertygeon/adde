import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { isControlKeyId } from "../control/envelope.js";
import { fileIdentity, type PhysicalDirectory } from "./store-writer-lease.js";

// Darwin sys/fcntl.h. This includes the last component and cannot be combined with O_NOFOLLOW.
const DARWIN_NOFOLLOW_ANY = 0x20000000;
export const KEY_BYTES = 32;

function unchanged(a: BigIntStats, b: BigIntStats) {
  return (
    fileIdentity(a) === fileIdentity(b) &&
    a.uid === b.uid &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size
  );
}

function inspect(root: PhysicalDirectory, parent: string, path: string) {
  const owner = BigInt(process.getuid?.() ?? -1);
  const base = lstatSync(root.path, { bigint: true });
  const directory = lstatSync(parent, { bigint: true });
  if (
    !base.isDirectory() ||
    fileIdentity(base) !== root.identity ||
    !directory.isDirectory() ||
    directory.uid !== owner ||
    (directory.mode & 0o7777n) !== 0o700n ||
    directory.dev !== base.dev ||
    realpathSync.native(parent) !== parent
  )
    return;
  const file = lstatSync(path, { bigint: true });
  if (
    !file.isFile() ||
    file.uid !== owner ||
    (file.mode & 0o7777n) !== 0o600n ||
    file.nlink !== 1n ||
    file.dev !== directory.dev ||
    file.size !== BigInt(KEY_BYTES) ||
    realpathSync.native(path) !== path
  )
    return;
  return { directory, file };
}

export function controlKeyPath(root: PhysicalDirectory, keyId: string) {
  if (!isControlKeyId(keyId)) throw new Error("invalid_key_id");
  return join(root.path, "capability-keys", keyId + ".key");
}

/** A private destination owned and erased by the verifier. Never open the path from a row. */
export function readControlKey(
  root: PhysicalDirectory,
  keyId: string,
  destination: Buffer,
): boolean {
  if (process.platform !== "darwin" || destination.length !== KEY_BYTES) return false;
  try {
    const path = controlKeyPath(root, keyId);
    const parent = join(root.path, "capability-keys");
    const before = inspect(root, parent, path);
    if (!before) return false;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | DARWIN_NOFOLLOW_ANY);
    try {
      if (!unchanged(before.file, fstatSync(fd, { bigint: true }))) return false;
      if (readSync(fd, destination, 0, KEY_BYTES, 0) !== KEY_BYTES) return false;
      const after = inspect(root, parent, path);
      return (
        !!after &&
        unchanged(before.directory, after.directory) &&
        unchanged(before.file, after.file) &&
        unchanged(before.file, fstatSync(fd, { bigint: true }))
      );
    } finally {
      closeSync(fd);
    }
  } catch {
    // Paths, OS errors and key material are not diagnostic fields.
    return false;
  }
}
