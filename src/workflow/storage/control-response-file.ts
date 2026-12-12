import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, opendir, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errCode } from "../../shared/errors.js";
import { err, ok, type ProjectId, type Result } from "../domain/index.js";
import {
  checkDirectory,
  fileIdentity,
  observeDirectory,
  PathIdentityError,
  type PhysicalDirectory,
} from "./store-writer-lease.js";

// Darwin O_NOFOLLOW_ANY protects every path component on open. Never wait on a FIFO.
const OPEN = constants.O_NONBLOCK | 0x20000000;
export interface ResponseDestination {
  readonly root: PhysicalDirectory;
  readonly vaultRoot: string;
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  readonly submissionId: string;
}
export type ResponseFileError = "response_conflict" | "response_io_uncertain";
type Action = "publish" | "verify" | "remove";
type State = "part" | "linked" | "final";
class Conflict extends Error {}
class StoreCheckFailure extends Error {}

function requirePrivate(stat: BigIntStats, directory: boolean) {
  if (
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    (stat.mode & 0o7777n) !== (directory ? 0o700n : 0o600n) ||
    stat.uid !== BigInt(process.getuid?.() ?? -1)
  )
    throw new Conflict();
}

async function entry(path: string) {
  try {
    const stat = await lstat(path, { bigint: true });
    requirePrivate(stat, false);
    return stat;
  } catch (cause) {
    if (errCode(cause) === "ENOENT") return null;
    throw cause;
  }
}

interface Names {
  readonly directory: PhysicalDirectory;
  readonly final: string;
  readonly part: string;
}

// macOS can resolve a spelling different from the one we own. Never adopt that alias.
async function exactNames(directory: string, required: Set<string>) {
  if (!required.size) return;
  for await (const name of await opendir(directory)) {
    required.delete(name.name);
    if (!required.size) return;
  }
  throw new Conflict();
}

async function inspect(names: Names) {
  const part = await entry(names.part);
  const final = await entry(names.final);
  const file = final ?? part;
  if (!file) return null;
  const owned = new Set<string>();
  if (part) owned.add(basename(names.part));
  if (final) owned.add(basename(names.final));
  if (
    file.nlink !== BigInt(owned.size) ||
    (part && final && (part.nlink !== 2n || fileIdentity(part) !== fileIdentity(final)))
  )
    throw new Conflict();
  await exactNames(names.directory.path, owned);
  const state: State = !final ? "part" : part ? "linked" : "final";
  return { state, file };
}

async function checkContent(
  handle: FileHandle,
  stat: BigIntStats,
  bytes: Buffer,
  partial: boolean,
) {
  if (stat.size > BigInt(bytes.length) || (!partial && stat.size !== BigInt(bytes.length)))
    throw new Conflict();
  const data = Buffer.alloc(Number(stat.size));
  let at = 0;
  while (at < data.length) {
    const n = await handle.read(data, at, data.length - at, at);
    if (!n.bytesRead) throw new Conflict();
    at += n.bytesRead;
  }
  if (!data.equals(bytes.subarray(0, at))) throw new Conflict();
  return at;
}

// Both directories are canonical. Compare a physical ancestor, including aliases on macOS.
async function requireSeparate(a: PhysicalDirectory, b: PhysicalDirectory) {
  const depth = (path: string) => path.split("/").filter(Boolean).length;
  const difference = depth(a.path) - depth(b.path);
  let path = difference > 0 ? a.path : b.path;
  for (let i = 0; i < Math.abs(difference); i++) path = dirname(path);
  const other = difference > 0 ? b : a;
  if (fileIdentity(await lstat(path, { bigint: true })) === other.identity) throw new Conflict();
}

async function usingHandle(handle: FileHandle, action: () => Promise<void>) {
  try {
    await action();
  } catch (cause) {
    try {
      await handle.close();
    } catch {
      console.warn("workflow_response_cleanup_failed");
    }
    throw cause;
  }
  await handle.close();
}

async function apply(
  scope: ResponseDestination,
  bytes: Buffer,
  action: Action,
  guard: () => Promise<void>,
) {
  const { root, projectId, storeSetId, submissionId } = scope;
  const alias = createHash("sha256")
    .update(JSON.stringify(["control-response-v1", projectId, storeSetId, submissionId]))
    .digest("hex");
  await checkDirectory(root);
  const directory = await observeDirectory(join(root.path, "control-responses"));
  const vault = await observeDirectory(resolve(scope.vaultRoot));
  await requireSeparate(directory, vault);
  const names: Names = {
    directory,
    part: join(directory.path, alias + ".part"),
    final: join(directory.path, alias + ".json"),
  };
  const folder = await open(directory.path, constants.O_RDONLY | constants.O_DIRECTORY | OPEN);
  await usingHandle(folder, async () => {
    const checkFolder = async () => {
      await checkDirectory(root);
      await checkDirectory(directory);
      await checkDirectory(vault);
      const info = await folder.stat({ bigint: true });
      requirePrivate(info, true);
      if (fileIdentity(info) !== directory.identity) throw new Conflict();
    };
    const check = async () => {
      try {
        await guard();
      } catch (cause) {
        // Store checks can throw native SQLite and path errors. They are not file outcomes.
        throw new StoreCheckFailure("response_store_check_failed", { cause });
      }
      await checkFolder();
    };
    await check();
    const original = await inspect(names);
    if (action !== "publish" && original?.state !== "final") {
      if (action !== "remove" || original) throw new Conflict();
      // An earlier collector may have removed it just before interruption.
      await folder.sync();
      await check();
      if (await inspect(names)) throw new Conflict();
      return;
    }
    const state = original?.state ?? "part";
    const creating = !original;
    const mode = state === "part" ? constants.O_RDWR : constants.O_RDONLY;
    const flags = creating ? mode | constants.O_CREAT | constants.O_EXCL : mode;
    const handle = await open(state === "part" ? names.part : names.final, flags | OPEN, 0o600);
    await usingHandle(handle, async () => {
      const id = fileIdentity(original?.file ?? (await handle.stat({ bigint: true })));
      async function verify(expected: State, partial = false) {
        await checkFolder();
        const current = await inspect(names);
        const stat = await handle.stat({ bigint: true });
        requirePrivate(stat, false);
        if (
          current?.state !== expected ||
          fileIdentity(current.file) !== id ||
          fileIdentity(stat) !== id ||
          stat.nlink !== current.file.nlink ||
          stat.size !== current.file.size ||
          stat.ctimeNs !== current.file.ctimeNs
        )
          throw new Conflict();
        const length = await checkContent(handle, stat, bytes, partial);
        const end = await handle.stat({ bigint: true });
        if (stat.size !== end.size || stat.ctimeNs !== end.ctimeNs || stat.mtimeNs !== end.mtimeNs)
          throw new Conflict();
        return length;
      }

      if (state === "part") {
        let at = await verify("part", true);
        while (at < bytes.length) {
          const { bytesWritten } = await handle.write(bytes, at, bytes.length - at, at);
          if (!bytesWritten) throw new Error("short_response_write");
          at += bytesWritten;
        }
        await handle.sync();
        await check();
        await verify("part");
        // Exclusive publication. Never replace a pre-existing final name.
        await link(names.part, names.final);
      }
      if (state !== "final") {
        await folder.sync();
        await check();
        await verify("linked");
        await unlink(names.part);
      }
      if (action === "publish") await folder.sync();
      await check();
      await verify("final");
      if (action === "remove") {
        await unlink(names.final);
        await folder.sync();
        await check();
        if (await inspect(names)) throw new Conflict();
      }
    });
  });
}

/** The owning daemon has the store lease and supplies the expected bytes from confirmed history. */
export async function responseFile(
  scope: ResponseDestination,
  bytes: Buffer,
  action: Action,
  guard: () => Promise<void>,
): Promise<Result<void, ResponseFileError>> {
  try {
    await apply(scope, bytes, action, guard);
    return ok(undefined);
  } catch (cause) {
    if (cause instanceof StoreCheckFailure) throw cause.cause;
    if (
      cause instanceof Conflict ||
      cause instanceof PathIdentityError ||
      ["EEXIST", "ELOOP", "ENOTDIR", "ENOENT"].includes(errCode(cause) ?? "")
    )
      return err("response_conflict");
    return err("response_io_uncertain");
  }
}
