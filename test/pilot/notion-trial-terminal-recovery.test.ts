import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { unlinkSync, symlinkSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verifyTrialRecoverySources } from "../../src/pilot/notion-orca/trial-terminal-recovery.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";

let dir: string;
beforeEach(async () => {
  const root = await realpath(new URL("../../node_modules/", import.meta.url));
  dir = await mkdtemp(join(root, ".adde-pty-history-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

async function history() {
  const host = {
    id: "fixture-repo::/synthetic/child",
    path: "/synthetic/child",
    selector: "identity:child",
  };
  const createdAt = 1_000_000;
  const origin = { host, createdAt };
  const workspace = "/synthetic/two-files";
  const dbPath = join(dir, "state_5.sqlite"),
    daemonLog = join(dir, "daemon.log"),
    store = join(dir, "trial.sqlite");
  const db = openWorkflowDatabase(await import("node:sqlite"), dbPath);
  try {
    db.exec("CREATE TABLE threads (cwd TEXT, id TEXT)");
  } finally {
    db.close();
  }
  const owners = vi.fn(async (_store: string) => [String(process.pid)]);
  const row = (event: string, offset: number, fields: Record<string, unknown> = {}) => ({
    src: "daemon",
    ts: new Date(createdAt + offset).toISOString(),
    event,
    ...fields,
  });
  const sessionId = host.id + "@@abcdef12";
  // The daemon's startup envelope has no per-session fields. The create event has a child pid.
  const rows = [
    row("startup", -6000),
    row("startup-command-delivery", 90, { sessionId, hasCommand: false, commandLength: 0 }),
    row("session-created", 100, { sessionId, pid: 1234 }),
    row("session-exited", 620, { sessionId, cause: "operator_close", code: 0 }),
    row("session-killed", 621, { sessionId }),
  ];
  const save = (records: unknown[], path = daemonLog) =>
    writeFile(path, records.map((x) => JSON.stringify(x)).join("\n") + "\n", { mode: 0o600 });
  await save(rows);
  const verify = () =>
    verifyTrialRecoverySources(origin, workspace, dir, store, { daemonLog, owners });
  return { host, dbPath, daemonLog, owners, row, rows, save, sessionId, verify, workspace };
}

it("reads the original daemon startup and exactly one four-event operator-closed shell beside an empty provider store", async () => {
  const f = await history();
  await expect(f.verify()).resolves.toMatchObject({ startup: { session: f.sessionId } });
  expect(f.owners).toHaveBeenCalledOnce();
  // Unrelated qualified PTYs remain outside this specific child. Rotation can split its lifetime.
  await f.save(f.rows.slice(0, 3), f.daemonLog + ".1");
  await f.save([
    ...f.rows.slice(3),
    f.row("session-created", 800, { sessionId: f.host.id + "-other@@abcdef12" }),
  ]);
  await expect(f.verify()).resolves.toMatchObject({ startup: { session: f.sessionId } });
});

it.each([
  "another PTY",
  "second create",
  "nonempty command",
  "missing command length",
  "missing hasCommand",
  "missing session",
  "missing cause",
  "wrong exit",
  "missing kill",
  "reordered",
  "different child",
  "outside startup window",
  "gap",
  "restart",
  "evicted prefix",
  "partial JSON",
])("cannot establish the original shell history with %s", async (variant) => {
  const f = await history();
  const [start, launch, create, exit, kill] = f.rows;
  let rows: unknown[] = [...f.rows];
  switch (variant) {
    case "another PTY":
      rows.push(f.row("session-created", 800, { sessionId: f.host.id + "@@00000002" }));
      break;
    case "second create":
      rows.push(f.row("session-created", 800, { sessionId: f.sessionId }));
      break;
    case "nonempty command":
      rows[1] = { ...launch, hasCommand: true, commandLength: 21 };
      break;
    case "missing command length":
      rows[1] = { ...launch, commandLength: undefined };
      break;
    case "missing hasCommand":
      rows[1] = { ...launch, hasCommand: undefined };
      break;
    case "missing session":
      rows[2] = { ...create, sessionId: undefined };
      break;
    case "missing cause":
      rows[3] = { ...exit, cause: undefined };
      break;
    case "wrong exit":
      rows[3] = { ...exit, cause: "exited" };
      break;
    case "missing kill":
      rows.pop();
      break;
    case "reordered":
      rows = [start, create, launch, exit, kill];
      break;
    case "different child":
      rows[2] = { ...create, worktreeId: "other-child" };
      break;
    case "outside startup window":
      rows[1] = f.row("startup-command-delivery", 12_000, {
        sessionId: f.sessionId,
        hasCommand: false,
        commandLength: 0,
      });
      break;
    case "gap":
      rows.push(f.row("log-entries-dropped", 900, { count: 1 }));
      break;
    case "restart":
      rows.push(f.row("startup", 900));
      break;
    case "evicted prefix":
      rows.shift();
      break;
    case "partial JSON":
      break;
  }
  if (variant === "partial JSON") await writeFile(f.daemonLog, "{");
  else await f.save(rows);
  await expect(f.verify()).rejects.toMatchObject({ stage: "recovery-pty-history" });
});

it.each(["fixture", "child", "missing provider database"])(
  "holds when the account has a %s conflict",
  async (variant) => {
    const f = await history();
    if (variant === "missing provider database") await rm(f.dbPath);
    else {
      const db = openWorkflowDatabase(await import("node:sqlite"), f.dbPath);
      try {
        db.prepare("INSERT INTO threads VALUES (?, ?)").run(
          variant === "fixture" ? f.workspace : f.host.path,
          "synthetic",
        );
      } finally {
        db.close();
      }
    }
    await expect(f.verify()).rejects.toMatchObject({ stage: "recovery-provider-history" });
  },
);

it.each([["9999"], [String(process.pid), "9999"], []])(
  "requires the inspecting controller to be the unique database owner (%j)",
  async (...pids) => {
    const f = await history();
    f.owners.mockResolvedValue(pids);
    await expect(f.verify()).rejects.toMatchObject({ stage: "recovery-controller" });
  },
);

async function linkedAccount() {
  const f = await history();
  const shared = join(dir, "default-account"),
    registered = join(dir, "registered-account");
  const sharedDb = join(shared, "state_5.sqlite"),
    sharedSessions = join(shared, "sessions");
  const dbLink = join(registered, "state_5.sqlite"),
    sessionLink = join(registered, "sessions");
  await mkdir(registered, { mode: 0o700 });
  await mkdir(shared, { mode: 0o700 });
  await mkdir(sharedSessions, { mode: 0o700 });
  await rename(f.dbPath, sharedDb);
  await chmod(sharedDb, 0o644);
  await symlink(sharedDb, dbLink);
  await symlink(sharedSessions, sessionLink);
  const check = () =>
    verifyTrialRecoverySources(
      { host: f.host, createdAt: 1_000_000 },
      f.workspace,
      registered,
      join(dir, "trial.sqlite"),
      {
        daemonLog: f.daemonLog,
        owners: f.owners,
        sharedAccount: shared,
      },
    );
  return { ...f, shared, sharedDb, sharedSessions, registered, dbLink, sessionLink, check };
}

it("reads the registered account's direct pair of links and sees uncheckpointed matching threads in the shared WAL", async () => {
  const f = await linkedAccount();
  await expect(f.check()).resolves.toMatchObject({ startup: { session: f.sessionId } });
  const db = openWorkflowDatabase(await import("node:sqlite"), f.sharedDb);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.prepare("INSERT INTO threads VALUES (?, ?)").run("/unrelated", "synthetic");
    await expect(f.check()).resolves.toMatchObject({ startup: { session: f.sessionId } });
    db.prepare("INSERT INTO threads VALUES (?, ?)").run(f.workspace, "synthetic-match");
    await expect(f.check()).rejects.toMatchObject({ stage: "recovery-provider-history" });
  } finally {
    db.close();
  }
});

it.each([
  "alternate DB",
  "chained DB link",
  "other sessions",
  "unpaired sessions",
  "private replacement DB",
  "writable DB",
  "hard-linked DB",
  "dangling sidecar",
  "sibling DB redirect",
])("refuses a registered account's %s", async (variant) => {
  const f = await linkedAccount();
  const other = join(dir, "other");
  switch (variant) {
    case "alternate DB":
      await rm(f.dbLink);
      await writeFile(other, "synthetic");
      await symlink(other, f.dbLink);
      break;
    case "chained DB link":
      await rm(f.dbLink);
      await symlink(f.sharedDb, other);
      await symlink(other, f.dbLink);
      break;
    case "other sessions":
      await rm(f.sessionLink);
      await mkdir(other);
      await symlink(other, f.sessionLink);
      break;
    case "unpaired sessions":
      await rm(f.sessionLink);
      await mkdir(f.sessionLink);
      break;
    case "private replacement DB":
      await rm(f.dbLink);
      await rename(f.sharedDb, f.dbLink);
      break;
    case "writable DB":
      await chmod(f.sharedDb, 0o666);
      break;
    case "hard-linked DB":
      await link(f.sharedDb, other);
      break;
    case "dangling sidecar":
      await symlink(other, f.sharedDb + "-wal");
      break;
    case "sibling DB redirect":
      await rename(f.sharedDb, other);
      await symlink(other, f.sharedDb);
      break;
  }
  await expect(f.check()).rejects.toMatchObject({ stage: "recovery-provider-history" });
});

it("detects replacement of the sessions link while the shared database is being read", async () => {
  const f = await linkedAccount();
  const { DatabaseSync } = await import("node:sqlite");
  const prepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(function (
    this: InstanceType<typeof DatabaseSync>,
    sql,
  ) {
    unlinkSync(f.sessionLink);
    symlinkSync(f.sharedSessions, f.sessionLink);
    return prepare.call(this, sql);
  });
  try {
    await expect(f.check()).rejects.toMatchObject({ stage: "recovery-provider-history" });
  } finally {
    spy.mockRestore();
  }
});
