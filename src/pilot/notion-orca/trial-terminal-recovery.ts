import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import { openWorkflowDatabase } from "../../workflow/sqlite.js";
import { TrialTerminalError } from "./trial-terminal.js";
import type { TrialWorktree } from "./trial-worktree.js";

const execute = promisify(execFile);
const logRow = z.object({
  src: z.literal("daemon"),
  ts: z.iso.datetime(),
  event: z.string().min(1),
  sessionId: z.unknown().optional(),
  worktreeId: z.unknown().optional(),
  hasCommand: z.unknown().optional(),
  commandLength: z.unknown().optional(),
  cause: z.unknown().optional(),
});
const shellEvents = [
  "startup-command-delivery",
  "session-created",
  "session-exited",
  "session-killed",
];

export interface TrialRecoveryOrigin {
  host: TrialWorktree;
  createdAt: number;
}

/** Only the installed daemon's complete time window can explain an old, unjournaled create boundary. */
async function requireClosedStartup({ host, createdAt }: TrialRecoveryOrigin, log: string) {
  const parts: string[] = [];
  const files = [];
  const now = Date.now();
  for (let n = 0; n < 3; ++n) {
    const path = n ? log + "." + n : log;
    const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await f.stat();
      if (
        !st.isFile() ||
        st.uid !== process.getuid?.() ||
        st.nlink !== 1 ||
        st.mode & 0o022 ||
        st.size > 8 * 1024 * 1024
      )
        throw Error();
      const text = await f.readFile("utf8");
      if (!text.endsWith("\n") || Buffer.byteLength(text) !== st.size) throw Error();
      const first = logRow.parse(JSON.parse(text.slice(0, text.indexOf("\n"))));
      parts.unshift(text);
      files.push({ path, st });
      if (Date.parse(first.ts) <= createdAt) break;
      if (n === 2) throw Error();
    } finally {
      await f.close();
    }
  }
  let count = 0,
    session: string | undefined,
    last = createdAt;
  const times: number[] = [];
  const prefix = host.id + "@@";
  for (const part of parts) {
    for (const line of part.trimEnd().split("\n")) {
      const row = logRow.parse(JSON.parse(line));
      const time = Date.parse(row.ts);
      const id =
        typeof row.sessionId === "string" ? row.sessionId.replace(/^local\|/u, "") : undefined;
      const belongs = id !== undefined && id.startsWith(prefix);
      if (time < createdAt) {
        if (belongs || row.worktreeId === host.id) throw Error();
        continue;
      }
      if (
        time > now ||
        [
          "log-entries-dropped",
          "daemon-log-closed",
          "startup",
          "shutdown",
          "shutdown-error",
        ].includes(row.event)
      )
        throw Error();
      if (!belongs) {
        if (row.worktreeId === host.id || (shellEvents.includes(row.event) && !id)) throw Error();
        continue;
      }
      if (
        row.event !== shellEvents[count] ||
        id.length <= prefix.length ||
        id.lastIndexOf("@@") !== host.id.length ||
        (row.worktreeId !== undefined && row.worktreeId !== host.id) ||
        (session !== undefined && session !== id) ||
        time < last
      )
        throw Error();
      if (count <= 1 && time - createdAt > 10_000) throw Error();
      if (count === 0 && (row.hasCommand !== false || row.commandLength !== 0)) throw Error();
      if (
        count === 2 &&
        (row.cause !== "operator_close" || (host.startupTerminalLastOutputAt ?? createdAt) > time)
      )
        throw Error();
      session = id;
      last = time;
      times.push(time);
      count++;
    }
  }
  if (count !== shellEvents.length) throw Error();
  for (const { path, st } of files) {
    const seen = await lstat(path);
    if (
      seen.ino !== st.ino ||
      seen.dev !== st.dev ||
      seen.size !== st.size ||
      seen.mtimeMs !== st.mtimeMs
    )
      throw Error();
  }
  return { session, times };
}

async function providerOrigin(account: string, shared: string) {
  const dbName = "state_5.sqlite";
  const logical = join(account, dbName);
  const paths = new Map<
    string,
    { ino: bigint; dev: bigint; mode: bigint; born: bigint; linkChanged?: bigint }
  >();
  async function record(path: string, kind: "file" | "directory" | "link") {
    const st = await lstat(path, { bigint: true });
    const link = kind === "link";
    if (
      Number(st.uid) !== process.getuid?.() ||
      (kind !== "directory" && st.nlink !== 1n) ||
      (!link && (st.mode & 0o022n) !== 0n) ||
      (link ? !st.isSymbolicLink() : kind === "file" ? !st.isFile() : !st.isDirectory())
    )
      throw Error();
    paths.set(path, {
      ino: st.ino,
      dev: st.dev,
      mode: st.mode,
      born: st.birthtimeNs,
      ...(link && { linkChanged: st.ctimeNs }),
    });
  }
  async function directLink(path: string, target: string) {
    await record(path, "link");
    if (
      resolve(dirname(path), await readlink(path)) !== target ||
      (await realpath(path)) !== target
    )
      throw Error();
  }
  if ((await realpath(account)) !== account) throw Error();
  await record(account, "directory");
  const physical = await realpath(logical);
  if (physical !== logical) {
    if (physical !== join(shared, dbName) || (await realpath(shared)) !== shared) throw Error();
    await record(shared, "directory");
    await directLink(logical, physical);
    const transcripts = join(shared, "sessions");
    await directLink(join(account, "sessions"), transcripts);
    await record(transcripts, "directory");
  } else {
    // A private DB cannot stand in for the shared one while the account still links its sessions.
    const sessions = join(account, "sessions");
    try {
      await record(sessions, "directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await record(physical, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      await record(physical + suffix, "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { physical, paths };
}

async function requireNoProviderThread(
  account: string,
  workspace: string,
  host: TrialWorktree,
  shared: string,
) {
  const origin = await providerOrigin(account, shared);
  // Use the physical DB so SQLite sees the same WAL and SHM as the original provider.
  const db = openWorkflowDatabase(await import("node:sqlite"), origin.physical, { readOnly: true });
  try {
    if (db.prepare("SELECT 1 FROM threads WHERE cwd IN (?, ?) LIMIT 1").get(workspace, host.path))
      throw Error();
    if (!isDeepStrictEqual(origin, await providerOrigin(account, shared))) throw Error();
    // Sidecars can come and go between two complete reads. Keep the identities of the original
    // account, database, and transcript directories for the final pre-create comparison.
    return new Map(
      [...origin.paths].filter(
        ([path]) =>
          !["-wal", "-shm", "-journal"].some((suffix) => path === origin.physical + suffix),
      ),
    );
  } finally {
    db.close();
  }
}

async function sqliteOwners(storePath: string) {
  // The original controller keeps this exact database open while it verifies or creates a terminal.
  const { stdout } = await execute("/usr/sbin/lsof", ["-nP", "-t", "--", storePath], {
    timeout: 5000,
  });
  return stdout.trim().split(/\s+/u);
}

export async function verifyTrialRecoverySources(
  origin: TrialRecoveryOrigin,
  workspace: string,
  account: string,
  storePath: string,
  sources: { daemonLog: string; owners: typeof sqliteOwners; sharedAccount?: string } = {
    daemonLog: join(homedir(), "Library", "Application Support", "Orca", "logs", "daemon.log"),
    owners: sqliteOwners,
  },
) {
  let stage = "recovery-controller";
  try {
    const owners = await sources.owners(storePath);
    if (owners.length !== 1 || owners[0] !== String(process.pid)) throw Error();
    stage = "recovery-pty-history";
    const startup = await requireClosedStartup(origin, sources.daemonLog);
    stage = "recovery-provider-history";
    const provider = await requireNoProviderThread(
      account,
      workspace,
      origin.host,
      sources.sharedAccount ?? join(homedir(), ".codex"),
    );
    return { startup, provider };
  } catch {
    throw new TrialTerminalError(stage, "The original pre-dispatch evidence is incomplete.");
  }
}
