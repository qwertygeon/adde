import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { isPilotDispatchKey } from "./ids.js";
import { openWorkflowDatabase } from "../../workflow/sqlite.js";

const execute = promisify(execFile);
const parentBranch = "refs/heads/feature/notion-orca-read";
const nameSchema = z.string().regex(/^adde-trial-[a-f0-9]{12}-[a-f0-9]{24}$/u);
const commitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const pathSchema = z.string().refine((value) => isAbsolute(value) && !/\p{Cc}/u.test(value));
const idSchema = z.string().min(1);
const timestampSchema = z.number().int().nonnegative();
const startupWindowMs = 10_000;
const handleSchema = z.string().regex(/^term_[a-zA-Z0-9_-]+$/u);
const localAddress = z.object({ environment: z.literal("local"), worktree: idSchema });
const orcaRow = z.object({
  id: idSchema,
  repoId: idSchema,
  path: pathSchema,
  hostId: z.literal("local"),
  identity: z.object({ key: idSchema }).nullish(),
  isMainWorktree: z.literal(false),
  branch: idSchema,
  removing: z.boolean().optional(),
  removalRecorded: z.boolean().optional(),
});
const childFields = z.object({
  parentWorktreeId: idSchema,
  childWorktreeIds: z.array(idSchema),
  baseRef: commitSchema,
  displayName: idSchema,
  comment: idSchema,
  // Orca may omit this optional field from a CLI-created worktree projection.
  orcaCreationSource: z.literal("runtime").optional(),
  cliProvenance: z
    .object({
      kind: z.literal("created-by-cli"),
      createdAt: timestampSchema.optional(),
      startupAgent: z.string().optional(),
    })
    .optional(),
  createdAt: timestampSchema.optional(),
  preserveBranchOnDelete: z.boolean().optional(),
});
const addressedRow = orcaRow.extend({ address: localAddress });
const addressedChild = addressedRow.extend({
  ...childFields.shape,
  parent: z.object({ state: z.literal("known"), address: localAddress }),
});
const terminalInventory = z.object({
  truncated: z.literal(false),
  totalCount: z.number().int().nonnegative(),
  terminals: z.array(z.object({ handle: handleSchema, incarnationId: idSchema.nullish() })),
  visualLayouts: z.array(z.unknown()).optional(),
});
const agentsSchema = z.object({
  truncated: z.literal(false),
  agents: z.array(z.object({ kind: z.string(), state: z.string() })),
});
const shellSchema = z.object({
  handle: handleSchema,
  incarnationId: idSchema,
  worktreeId: idSchema,
  worktreePath: pathSchema,
  executionHostId: z.literal("local"),
  connected: z.literal(true),
  writable: z.literal(true),
  orphaned: z.boolean().optional(),
  agentIdentity: z.nullish(z.never()),
  agentWait: z.nullish(z.never()),
  lastOutputAt: z.union([z.number(), z.iso.datetime()]),
});
const startupSchema = z.object({
  handle: handleSchema,
  incarnationId: idSchema,
  lastOutputAt: z.number(),
});
const hostSchema = z.object({ path: pathSchema, id: idSchema, selector: idSchema });
const parentSchema = hostSchema.extend({ repoId: idSchema, common: pathSchema });
const intentSchema = z.object({
  v: z.literal(1),
  key: z.string().refine(isPilotDispatchKey),
  name: nameSchema,
  base: commitSchema,
  parent: parentSchema,
});
const receiptSchema = hostSchema.extend({
  startup: startupSchema.optional(),
});
const fileVersion = z.object({ identity: z.string(), digest: z.string() });
const branchEvidenceSchema = z.object({
  ref: z.string(),
  head: commitSchema,
  checkout: hostSchema,
  parentBranch: z.literal(parentBranch),
  config: z.string(),
  reference: fileVersion,
  reflog: fileVersion,
});
type Host = z.infer<typeof hostSchema>;
type Parent = z.infer<typeof parentSchema>;
type Intent = z.infer<typeof intentSchema>;
type Receipt = z.infer<typeof receiptSchema>;
type Startup = z.infer<typeof startupSchema>;

export interface TrialWorktree extends Host {
  startupTerminalHandle?: string;
  startupTerminalIncarnationId?: string;
  startupTerminalLastOutputAt?: number;
}

export interface TrialWorktreeDependencies {
  orca: string;
  run: (command: string, args: string[], cwd: string) => Promise<string>;
  now?: () => number;
  nonce?: () => string;
  wait?: (milliseconds: number) => Promise<void>;
}

const defaultDependencies = (): TrialWorktreeDependencies => ({
  orca: process.env.ORCA_CLI_COMMAND ?? "orca",
  run: async (command, args, cwd) => {
    // Inherited overrides must not retarget the Git commands nor the Git Orca starts.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/u.test(key)),
    );
    if (command === "/usr/bin/git") env.GIT_OPTIONAL_LOCKS = "0";
    const { stdout } = await execute(command, args, {
      cwd,
      env,
      timeout: 110_000,
      maxBuffer: 2 ** 21,
    });
    return stdout;
  },
});

const intentFile = "orca-worktree-intent.json";
const receiptFile = "orca-worktree-receipt.json";
const removalFile = "orca-worktree-removal.json";
const branchEvidenceFile = "orca-worktree-branch.json";
const releaseLockFile = "orca-worktree-release.sqlite";
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const exists = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

function requireInvariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function canonicalDirectory(path: string, privateMode?: number): Promise<void> {
  pathSchema.parse(path);
  const stat = await lstat(path);
  requireInvariant(
    (await realpath(path)) === path &&
      stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      (privateMode === undefined
        ? (stat.mode & 0o022) === 0
        : (stat.mode & 0o7777) === privateMode),
    "The trial requires an exact owner-controlled directory.",
  );
}

async function readRecord<T>(dir: string, name: string, schema: z.ZodType<T>) {
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat();
    requireInvariant(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid?.() &&
        (stat.mode & 0o7777) === 0o600 &&
        stat.size <= 16_384,
      "The trial worktree record is invalid.",
    );
    const contents = await file.readFile("utf8");
    // A partial removal marker still fences acquisition. Release rechecks the whole child.
    const record =
      name === removalFile && "true\n".startsWith(contents)
        ? true
        : (JSON.parse(contents) as unknown);
    return schema.parse(record);
  } finally {
    await file.close();
  }
}

async function saveRecord(dir: string, name: string, value: unknown): Promise<boolean> {
  const file = await open(join(dir, name), "wx", 0o600).catch((error: unknown) => {
    if (exists(error)) return undefined;
    throw error;
  });
  if (file === undefined) return false;
  try {
    await file.writeFile(JSON.stringify(value) + "\n");
    await file.sync();
  } finally {
    await file.close();
  }
  const directory = await open(dir, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return true;
}

async function orca<T>(
  deps: TrialWorktreeDependencies,
  cwd: string,
  schema: z.ZodType<T>,
  ...args: string[]
): Promise<T> {
  const output = await deps.run(deps.orca, [...args, "--environment", "local", "--json"], cwd);
  return z.object({ ok: z.literal(true), result: schema }).parse(JSON.parse(output) as unknown)
    .result;
}

const git = (deps: TrialWorktreeDependencies, path: string, ...args: string[]) =>
  deps.run("/usr/bin/git", ["-C", path, ...args], path);
const fullBranch = (name: string) => (name.startsWith("refs/heads/") ? name : `refs/heads/${name}`);
const branchRef = (intent: Intent) => fullBranch(intent.name);
const ownershipComment = (intent: Intent) => `ADDE trial ${intent.name}`;
const keyHash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 12);

function address(row: z.infer<typeof addressedRow>): Host {
  const selector = row.identity ? `identity:${row.identity.key}` : `id:${row.id}`;
  requireInvariant(
    row.id === `${row.repoId}::${row.path}` &&
      row.address.worktree === selector &&
      !row.removing &&
      !row.removalRecorded,
    "Orca did not verify one exact local worktree address.",
  );
  return { id: row.id, path: row.path, selector };
}

function sameHost(left: Host, right: Host): boolean {
  return left.id === right.id && left.path === right.path && left.selector === right.selector;
}

function disjoint(left: string, right: string): boolean {
  const outside = (from: string, to: string) => relative(from, to).startsWith("../");
  return outside(left, right) && outside(right, left);
}

const checkoutSchema = z.object({ path: pathSchema, head: commitSchema, branch: z.string() });
async function gitWorktrees(deps: TrialWorktreeDependencies, path: string) {
  const rows = (await git(deps, path, "worktree", "list", "--porcelain", "-z"))
    .split("\0\0")
    .filter(Boolean)
    .map((row) => {
      const [header, ...fields] = row.split("\0");
      requireInvariant(
        header && header.startsWith("worktree "),
        "Git returned an invalid worktree list.",
      );
      return {
        path: pathSchema.parse(header.slice(9)),
        head: fields.find((value) => value.startsWith("HEAD "))?.slice(5),
        branch: fields.find((value) => value.startsWith("branch "))?.slice(7),
        locked: fields.some((value) => /^(?:locked|prunable)(?: |$)/u.test(value)),
      };
    });
  requireInvariant(rows.length > 0, "Git returned no primary worktree.");
  return rows;
}

async function checkoutCommon(deps: TrialWorktreeDependencies, path: string): Promise<string> {
  await canonicalDirectory(path);
  const output = await git(
    deps,
    path,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  );
  const [root, common, ...remaining] = output.trimEnd().split("\n");
  requireInvariant(root === path && common && remaining.length === 0, "Git checkout root changed.");
  pathSchema.parse(common);
  requireInvariant((await realpath(common)) === common, "Git common directory is not canonical.");
  return common;
}

async function verifyParent(deps: TrialWorktreeDependencies, path: string) {
  const common = await checkoutCommon(deps, path);
  const [, ...linked] = await gitWorktrees(deps, path);
  const checkouts = linked.filter((row) => row.path === path && !row.locked);
  const checkout = checkoutSchema.parse(checkouts.length === 1 ? checkouts[0] : undefined);
  requireInvariant(
    checkout.branch === parentBranch,
    "The trial requires the pilot developer branch.",
  );
  const { worktree: row } = await orca(
    deps,
    path,
    z.object({ worktree: addressedRow }),
    "worktree",
    "current",
  );
  const host = address(row);
  requireInvariant(
    host.path === path && fullBranch(row.branch) === parentBranch,
    "The active Orca worktree must be the exact pilot developer checkout.",
  );
  return { parent: { ...host, common, repoId: row.repoId }, base: checkout.head };
}

function verifyRecordedParent(actual: Parent, expected: Parent) {
  requireInvariant(
    sameHost(actual, expected) &&
      actual.common === expected.common &&
      actual.repoId === expected.repoId,
    "The recorded pilot parent changed.",
  );
}

async function branchExists(deps: TrialWorktreeDependencies, intent: Intent): Promise<boolean> {
  return (
    (await git(
      deps,
      intent.parent.path,
      "for-each-ref",
      "--format=%(refname)",
      branchRef(intent),
    )) !== ""
  );
}

function matchChild(row: z.infer<typeof orcaRow> & z.infer<typeof childFields>, intent: Intent) {
  return (
    row.repoId === intent.parent.repoId &&
    row.id === `${row.repoId}::${row.path}` &&
    disjoint(row.path, intent.parent.path) &&
    fullBranch(row.branch) === branchRef(intent) &&
    row.parentWorktreeId === intent.parent.id &&
    row.baseRef === intent.base &&
    row.displayName === intent.name &&
    row.comment === ownershipComment(intent) &&
    row.preserveBranchOnDelete !== true &&
    !row.removing &&
    !row.removalRecorded
  );
}

async function findChild(deps: TrialWorktreeDependencies, intent: Intent) {
  const rows = await gitWorktrees(deps, intent.parent.path);
  const matching = rows.filter((row) => row.branch === branchRef(intent));
  if (matching.length === 0) return undefined;
  const checkout = checkoutSchema.parse(matching.length === 1 ? matching[0] : undefined);
  requireInvariant(
    matching[0]?.locked === false &&
      checkout.path !== rows[0]?.path &&
      disjoint(checkout.path, intent.parent.path) &&
      checkout.head === intent.base &&
      (await checkoutCommon(deps, checkout.path)) === intent.parent.common,
    "The trial child checkout changed.",
  );
  const { worktree: child } = await orca(
    deps,
    intent.parent.path,
    z.object({ worktree: addressedChild }),
    "worktree",
    "show",
    "--worktree",
    `id:${intent.parent.repoId}::${checkout.path}`,
  );
  requireInvariant(
    child.path === checkout.path &&
      matchChild(child, intent) &&
      child.parent.address.worktree === `id:${intent.parent.id}` &&
      child.identity !== undefined &&
      child.identity !== null,
    "Orca did not verify the exact trial child and its local lineage.",
  );
  return {
    ...address(child),
    childCount: child.childWorktreeIds.length,
    createdAt: child.createdAt,
    cliProvenance: child.cliProvenance,
  };
}

function asTrialHost(receipt: Receipt): TrialWorktree {
  const { path, id, selector, startup } = receipt;
  return startup === undefined
    ? { path, id, selector }
    : {
        path,
        id,
        selector,
        startupTerminalHandle: startup.handle,
        startupTerminalIncarnationId: startup.incarnationId,
        startupTerminalLastOutputAt: startup.lastOutputAt,
      };
}

async function listTerminals(deps: TrialWorktreeDependencies, host: Host, cwd: string) {
  const listing = await orca(
    deps,
    cwd,
    terminalInventory,
    "terminal",
    "list",
    "--worktree",
    host.selector,
    "--include-visual-layouts",
  );
  requireInvariant(
    listing.totalCount === listing.terminals.length,
    "Incomplete terminal inventory.",
  );
  return listing;
}

function pristineShellPrompt(lines: string[], path: string): boolean {
  const prompt = lines[0];
  if (lines.length === 2 && prompt && /^╰─ +─╯$/u.test(lines[1] ?? "")) {
    const header = /^╭─    (\S+)    (\S+) ─+ ✔  [0-2]\d:[0-5]\d:[0-5]\d  ─╮$/u.exec(
      prompt,
    );
    if (!header) return false;
    const [, location, branch] = header;
    const name = basename(path);
    const shortened = /^(adde-trial-[a-f0-9]+)…([a-f0-9]{8,})$/u.exec(branch ?? "");
    return Boolean(
      location &&
      /^(?:~\/|\/)/u.test(location) &&
      basename(location) === name &&
      (branch === name ||
        (shortened?.[1] &&
          shortened[2] &&
          name.startsWith(shortened[1]) &&
          name.endsWith(shortened[2]))),
    );
  }
  const last = lines.at(-1);
  return Boolean(
    last &&
    /[%$#>❯]$/u.test(last) &&
    (lines.length === 1 || (lines.length === 2 && /^Last login: /u.test(prompt ?? ""))),
  );
}

async function inspectStartupShell(
  deps: TrialWorktreeDependencies,
  host: Host,
  cwd: string,
  handle: string,
): Promise<Startup> {
  const observe = () =>
    orca(deps, cwd, z.object({ terminal: shellSchema }), "terminal", "show", "--terminal", handle);
  const { terminal } = await observe();
  requireInvariant(
    terminal.handle === handle &&
      terminal.worktreeId === host.id &&
      terminal.worktreePath === host.path &&
      !terminal.orphaned,
    "The startup shell is outside the trial child.",
  );
  const { terminal: stream } = await orca(
    deps,
    cwd,
    z.object({
      terminal: z.object({
        handle: handleSchema,
        status: z.literal("running"),
        source: z.literal("stream"),
        truncated: z.literal(false),
        limited: z.literal(false),
        tail: z.array(z.string()),
        draft: z.string().optional(),
      }),
    }),
    "terminal",
    "read",
    "--terminal",
    handle,
    "--limit",
    "20",
  );
  const lines = stream.tail.map((line) => stripVTControlCharacters(line).trim()).filter(Boolean);
  requireInvariant(
    stream.handle === handle && !stream.draft && pristineShellPrompt(lines, host.path),
    "The initial terminal has no verified untouched shell prompt.",
  );
  const { agents } = await orca(
    deps,
    cwd,
    agentsSchema,
    "agent",
    "list",
    "--worktree",
    host.selector,
  );
  requireInvariant(agents.length === 0, "An agent is using the initial terminal.");
  const { terminal: repeated } = await observe();
  requireInvariant(
    repeated.worktreeId === terminal.worktreeId &&
      repeated.worktreePath === terminal.worktreePath &&
      repeated.handle === handle &&
      repeated.incarnationId === terminal.incarnationId &&
      repeated.lastOutputAt === terminal.lastOutputAt &&
      !repeated.orphaned,
    "The initial terminal changed while it was checked.",
  );
  return {
    handle,
    incarnationId: terminal.incarnationId,
    lastOutputAt:
      typeof terminal.lastOutputAt === "number"
        ? terminal.lastOutputAt
        : Date.parse(terminal.lastOutputAt),
  };
}

async function findNewStartupShell(
  deps: TrialWorktreeDependencies,
  child: Host,
  cwd: string,
  started: number,
): Promise<Startup | undefined> {
  const wait = deps.wait ?? sleep;
  const now = deps.now ?? Date.now;
  const deadline = performance.now() + 2500;
  let observed: z.infer<typeof terminalInventory>["terminals"][number] | undefined;
  for (let attempt = 0; attempt < 6 && performance.now() < deadline; attempt += 1) {
    try {
      const { terminals } = await listTerminals(deps, child, cwd);
      const only = terminals[0];
      if (
        terminals.length > 1 ||
        (observed &&
          (only?.handle !== observed.handle ||
            (observed.incarnationId != null && only.incarnationId !== observed.incarnationId)))
      ) {
        return undefined;
      }
      if (only?.incarnationId) {
        observed = only;
        const shell = await inspectStartupShell(deps, child, cwd, only.handle);
        const latest = Math.min(now(), started + startupWindowMs);
        if (shell.incarnationId !== only.incarnationId) return undefined;
        if (shell.lastOutputAt >= started && shell.lastOutputAt <= latest) return shell;
      }
    } catch (error) {
      // Readiness can lag the create receipt. An unverifiable shell stays untouched.
      if (!(error instanceof Error)) throw error;
    }
    if (attempt < 5) await wait(250);
  }
  return undefined;
}

/** Recheck the exact, journaled default shell immediately before an authorized close. */
export async function requireIdleTrialStartupTerminal(
  host: TrialWorktree,
  deps = defaultDependencies(),
): Promise<void> {
  const handle = handleSchema.parse(host.startupTerminalHandle);
  const listing = await listTerminals(deps, host, host.path);
  requireInvariant(
    listing.totalCount === 1 && listing.terminals[0]?.handle === handle,
    "The worktree's only terminal must be its recorded startup shell.",
  );
  const shell = await inspectStartupShell(deps, host, host.path, handle);
  requireInvariant(
    shell.incarnationId === host.startupTerminalIncarnationId &&
      shell.lastOutputAt === host.startupTerminalLastOutputAt,
    "The recorded startup terminal changed.",
  );
}

/** Reserve one child for the attempt, or recover the exact child after an unknown response. */
export async function acquireTrialWorktree(
  dir: string,
  parentPath: string,
  attemptKey: string,
  deps = defaultDependencies(),
): Promise<TrialWorktree> {
  await canonicalDirectory(dir, 0o700);
  requireInvariant(isPilotDispatchKey(attemptKey), "Invalid trial attempt key.");
  const { parent, base } = await verifyParent(deps, parentPath);
  let intent = await readRecord(dir, intentFile, intentSchema);
  let created: z.infer<typeof orcaRow> | undefined;
  let started = 0;
  const now = deps.now ?? Date.now;
  if (intent === undefined) {
    requireInvariant(
      !(await readRecord(dir, receiptFile, receiptSchema)) &&
        !(await readRecord(dir, removalFile, z.literal(true))),
      "The existing child has no matching creation intent.",
    );
    intent = {
      v: 1,
      key: attemptKey,
      name: nameSchema.parse(
        `adde-trial-${keyHash(attemptKey)}-${deps.nonce?.() ?? randomBytes(12).toString("hex")}`,
      ),
      base,
      parent,
    };
    requireInvariant(!(await branchExists(deps, intent)), "The trial branch already exists.");
    requireInvariant(
      await saveRecord(dir, intentFile, intent),
      "A trial worktree claim is already in progress.",
    );
    started = now();
    const { worktree } = await orca(
      deps,
      parentPath,
      z.object({ worktree: orcaRow.extend(childFields.shape) }),
      "worktree",
      "create",
      "--repo",
      `id:${parent.repoId}`,
      "--name",
      intent.name,
      "--branch",
      intent.name,
      "--base-branch",
      intent.base,
      "--parent-worktree",
      parent.selector,
      "--comment",
      ownershipComment(intent),
      "--setup",
      "skip",
    );
    requireInvariant(matchChild(worktree, intent), "Orca returned an unexpected trial child.");
    created = worktree;
  }
  requireInvariant(
    intent.key === attemptKey && intent.name.startsWith(`adde-trial-${keyHash(attemptKey)}-`),
    "The trial worktree belongs to another attempt.",
  );
  verifyRecordedParent(parent, intent.parent);
  requireInvariant(
    !(await readRecord(dir, removalFile, z.literal(true))),
    "Removal of the trial child was already requested.",
  );
  const child = await findChild(deps, intent);
  requireInvariant(child, "Trial worktree creation is unresolved. Inspect the original attempt.");
  requireInvariant(
    created === undefined ||
      (created.id === child.id && child.selector === `identity:${created.identity?.key}`),
    "Orca child receipt changed.",
  );
  const previous = await readRecord(dir, receiptFile, receiptSchema);
  if (previous) {
    requireInvariant(sameHost(child, previous), "The recorded trial child changed.");
    return asTrialHost(previous);
  }
  const receipt: Receipt = { id: child.id, path: child.path, selector: child.selector };
  if (created) {
    const startup = await findNewStartupShell(
      deps,
      child,
      parentPath,
      Math.max(started, child.createdAt ?? 0),
    );
    if (startup) receipt.startup = startup;
  }
  if (await saveRecord(dir, receiptFile, receipt)) return asTrialHost(receipt);
  const winner = await readRecord(dir, receiptFile, receiptSchema);
  requireInvariant(winner && sameHost(child, winner), "The recorded trial child changed.");
  return asTrialHost(winner);
}

async function verifyCheckoutAbsent(
  deps: TrialWorktreeDependencies,
  intent: Intent,
  receipt: Receipt,
) {
  if (
    (await gitWorktrees(deps, intent.parent.path)).some(
      (row) => row.path === receipt.path || row.branch === branchRef(intent),
    )
  ) {
    return false;
  }
  const pathExists = await lstat(receipt.path).then(
    () => true,
    (error: unknown) => {
      if (missing(error)) return false;
      throw error;
    },
  );
  if (pathExists) return false;
  const { worktrees, totalCount } = await orca(
    deps,
    intent.parent.path,
    z.object({
      worktrees: z.array(z.object({ worktreeId: idSchema, path: z.string(), hostId: z.string() })),
      totalCount: z.number().int().nonnegative(),
      truncated: z.literal(false),
    }),
    "worktree",
    "ps",
    "--limit",
    "10000",
  );
  return (
    worktrees.length === totalCount &&
    worktrees.some((row) => row.hostId === "local" && row.worktreeId === intent.parent.id) &&
    !worktrees.some(
      (row) =>
        row.hostId === "local" && (row.worktreeId === receipt.id || row.path === receipt.path),
    )
  );
}

async function readVerifiedTrialWorktree(
  dir: string,
  attemptKey: string,
  deps: TrialWorktreeDependencies,
  recoveryParent?: string,
) {
  await canonicalDirectory(dir, 0o700);
  const intent = await readRecord(dir, intentFile, intentSchema);
  const receipt = await readRecord(dir, receiptFile, receiptSchema);
  if (intent === undefined && receipt === undefined) return undefined;
  requireInvariant(
    intent?.key === attemptKey &&
      intent.name.startsWith(`adde-trial-${keyHash(attemptKey)}-`) &&
      receipt,
    "The requested attempt has no verified trial child receipt.",
  );
  if (recoveryParent !== undefined)
    requireInvariant(
      intent.parent.path === recoveryParent &&
        !(await readRecord(dir, removalFile, z.literal(true))),
      "The original trial parent is unavailable for recovery.",
    );
  const { parent } = await verifyParent(deps, intent.parent.path);
  verifyRecordedParent(parent, intent.parent);
  const child = await findChild(deps, intent);
  if (!child && (await verifyCheckoutAbsent(deps, intent, receipt))) return undefined;
  requireInvariant(child && sameHost(child, receipt), "The recorded trial child changed.");
  return { receipt, child };
}

/** Inspect the existing attempt through its recorded child without acquiring another checkout. */
export async function readTrialWorktree(
  dir: string,
  attemptKey: string,
  deps = defaultDependencies(),
): Promise<TrialWorktree | undefined> {
  const verified = await readVerifiedTrialWorktree(dir, attemptKey, deps);
  return verified && asTrialHost(verified.receipt);
}

/** Recovery must find the existing CLI-created child without claiming a checkout or a new shell. */
export async function readTrialRecoveryHost(
  dir: string,
  attemptKey: string,
  parent: string,
  deps = defaultDependencies(),
) {
  const verified = await readVerifiedTrialWorktree(dir, attemptKey, deps, parent);
  const child = verified?.child;
  requireInvariant(
    verified &&
      child &&
      child.childCount === 0 &&
      child.createdAt !== undefined &&
      child.cliProvenance?.createdAt !== undefined &&
      child.cliProvenance.createdAt <= child.createdAt &&
      child.cliProvenance.startupAgent === undefined,
    "The original trial child has no verified creation record.",
  );
  return { host: asTrialHost(verified.receipt), createdAt: child.createdAt };
}

/** Reconcile a controller-observed initial shell when the original worktree receipt lacked it. */
export async function readTrialStartupShell(
  dir: string,
  attemptKey: string,
  observed: Startup,
  deps = defaultDependencies(),
): Promise<TrialWorktree | undefined> {
  const verified = await readVerifiedTrialWorktree(dir, attemptKey, deps);
  if (!verified) return undefined;
  requireInvariant(
    !(await readRecord(dir, removalFile, z.literal(true))),
    "Removal of the trial child was already requested.",
  );
  const expected = startupSchema.parse(observed);
  const { child, receipt } = verified;
  const now = (deps.now ?? Date.now)();
  requireInvariant(
    child.createdAt !== undefined &&
      child.cliProvenance?.createdAt !== undefined &&
      child.cliProvenance.startupAgent === undefined &&
      child.cliProvenance.createdAt <= child.createdAt &&
      expected.lastOutputAt >= child.createdAt &&
      expected.lastOutputAt <= Math.min(now, child.createdAt + startupWindowMs),
    "The observed shell is outside the recorded worktree startup window.",
  );
  const startup = receipt.startup ?? expected;
  requireInvariant(
    startup.handle === expected.handle &&
      startup.incarnationId === expected.incarnationId &&
      startup.lastOutputAt === expected.lastOutputAt,
    "The observed startup shell does not match the recorded shell.",
  );
  const host = asTrialHost({ ...receipt, startup });
  await requireIdleTrialStartupTerminal(host, deps);
  return host;
}

async function noOpenFiles(deps: TrialWorktreeDependencies, host: Host, cwd: string) {
  try {
    await deps.run("/usr/sbin/lsof", ["-nP", "-F", "p", "+D", host.path], cwd);
    return false;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === 1 &&
      "stdout" in error &&
      error.stdout === "" &&
      "stderr" in error &&
      error.stderr === ""
    )
      return true;
    throw error;
  }
}

/** Preparation and release share one OS-released writer lock for the private trial. */
export async function lockTrialWorktree(dir: string) {
  const path = join(dir, releaseLockFile);
  try {
    // Closing a separate descriptor for an existing file can release SQLite's POSIX lock.
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (!exists(error)) throw error;
  }
  const before = await lstat(path);
  requireInvariant(
    before.isFile() &&
      before.nlink === 1 &&
      before.uid === process.getuid?.() &&
      (before.mode & 0o7777) === 0o600,
    "The trial worktree release lock is invalid.",
  );
  const db = openWorkflowDatabase(await import("node:sqlite"), path, { timeoutMs: 1 });
  try {
    // The transaction holds the local exclusive writer claim until close or process exit.
    db.exec("BEGIN IMMEDIATE");
    const current = await lstat(path);
    requireInvariant(
      current.dev === before.dev &&
        current.ino === before.ino &&
        current.nlink === before.nlink &&
        current.mode === before.mode &&
        current.uid === before.uid,
      "The trial worktree release lock changed.",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

async function readGitRefFile(path: string) {
  requireInvariant((await realpath(path)) === path, "The Git reference path changed.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    requireInvariant(
      before.isFile() &&
        before.nlink === 1n &&
        before.uid === BigInt(process.getuid?.() ?? -1) &&
        (before.mode & 0o022n) === 0n &&
        before.size <= 16_384n,
      "The Git reference file is unverified.",
    );
    const identity = (stat: typeof before) =>
      [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join("/");
    const bytes = await file.readFile();
    requireInvariant(
      identity(before) === identity(await lstat(path, { bigint: true })),
      "The Git reference file changed while it was read.",
    );
    return {
      contents: bytes.toString("utf8"),
      version: {
        identity: identity(before),
        digest: createHash("sha256").update(bytes).digest("hex"),
      },
    };
  } finally {
    await file.close();
  }
}

async function branchEvidence(
  deps: TrialWorktreeDependencies,
  intent: Intent,
  checkout: Host,
  parentHead: string,
): Promise<z.infer<typeof branchEvidenceSchema> | undefined> {
  try {
    const { path, common } = intent.parent;
    const ref = branchRef(intent);
    await git(deps, path, "merge-base", "--is-ancestor", intent.base, parentHead);
    const config = await git(
      deps,
      path,
      "config",
      "--null",
      "--show-origin",
      "--show-scope",
      "--get-regexp",
      `^branch\\.${intent.name}\\.`,
    ).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === 1 &&
        "stdout" in error &&
        error.stdout === "" &&
        "stderr" in error &&
        error.stderr === ""
      )
        return "";
      throw error;
    });
    // The Orca-created base pin is the only branch configuration eligible for removal.
    const orcaBase = `local\0file:${join(common, "config")}\0branch.${intent.name}.base\n${intent.base}\0`;
    if (config !== "" && config !== orcaBase) return undefined;
    const reference = await readGitRefFile(join(common, ref));
    const reflog = await readGitRefFile(join(common, "logs", ref));
    const creation = `${"0".repeat(intent.base.length)} ${intent.base} `;
    if (
      reference.contents !== `${intent.base}\n` ||
      !reflog.contents.startsWith(creation) ||
      !reflog.contents.trimEnd().endsWith(`\tbranch: Created from ${intent.base}`) ||
      reflog.contents.trimEnd().includes("\n")
    )
      return undefined;
    return {
      ref,
      head: intent.base,
      checkout: hostSchema.parse(checkout),
      parentBranch,
      config,
      reference: reference.version,
      reflog: reflog.version,
    };
  } catch {
    // Inspection failures retain branch data.
    return undefined;
  }
}

async function finishRemoval(
  dir: string,
  deps: TrialWorktreeDependencies,
  intent: Intent,
  receipt: Receipt,
  absent: "removed" | "absent",
): Promise<"removed" | "absent" | "pending"> {
  if (!(await verifyCheckoutAbsent(deps, intent, receipt))) return "pending";
  if (!(await branchExists(deps, intent))) return absent;
  if (!(await readRecord(dir, removalFile, z.literal(true)))) return "pending";
  const expected = await readRecord(dir, branchEvidenceFile, branchEvidenceSchema);
  if (!expected) return "pending";
  const { parent, base } = await verifyParent(deps, intent.parent.path);
  verifyRecordedParent(parent, intent.parent);
  const actual = await branchEvidence(deps, intent, receipt, base);
  if (!actual || !isDeepStrictEqual(actual, expected)) return "pending";
  await git(deps, parent.path, "branch", "-d", "--", intent.name);
  return (await branchExists(deps, intent)) ? "pending" : "removed";
}

/** Remove only the exact unchanged child once Git, Orca and local processes release it. */
export async function releaseTrialWorktree(
  dir: string,
  options: { attemptKey?: string; dependencies?: TrialWorktreeDependencies } = {},
): Promise<"removed" | "absent" | "pending"> {
  let lock: Awaited<ReturnType<typeof lockTrialWorktree>> | undefined;
  try {
    const deps = options.dependencies ?? defaultDependencies();
    await canonicalDirectory(dir, 0o700);
    const intent = await readRecord(dir, intentFile, intentSchema);
    const receipt = await readRecord(dir, receiptFile, receiptSchema);
    if (intent === undefined) return receipt === undefined ? "absent" : "pending";
    if (
      !receipt ||
      (options.attemptKey !== undefined && options.attemptKey !== intent.key) ||
      !intent.name.startsWith(`adde-trial-${keyHash(intent.key)}-`)
    )
      return "pending";
    lock = await lockTrialWorktree(dir);
    const { parent, base } = await verifyParent(deps, intent.parent.path);
    verifyRecordedParent(parent, intent.parent);
    const child = await findChild(deps, intent);
    if (child === undefined) return await finishRemoval(dir, deps, intent, receipt, "absent");
    if (!sameHost(child, receipt) || child.childCount !== 0) return "pending";
    const previouslyRequested = await readRecord(dir, removalFile, z.literal(true));
    const cwd = parent.path;
    const terminals = await listTerminals(deps, child, cwd);
    if (terminals.totalCount || terminals.visualLayouts?.length) return "pending";
    const { agents } = await orca(
      deps,
      cwd,
      agentsSchema,
      "agent",
      "list",
      "--worktree",
      child.selector,
    );
    if (agents.some((agent) => agent.kind !== "terminal" || agent.state !== "done"))
      return "pending";
    const { tabs } = await orca(
      deps,
      cwd,
      z.object({ tabs: z.array(z.unknown()) }),
      "tab",
      "list",
      "--worktree",
      child.selector,
    );
    if (tabs.length || !(await noOpenFiles(deps, child, cwd))) return "pending";
    const { runtime } = await orca(
      deps,
      cwd,
      z.object({
        runtime: z.object({ reachable: z.literal(true), capabilities: z.array(z.string()) }),
      }),
      "status",
    );
    if (
      !runtime.capabilities.includes("worktree.remove-branch-policy.v1") ||
      (previouslyRequested && !runtime.capabilities.includes("worktree.background-removal.v1"))
    )
      return "pending";
    const index = await git(deps, child.path, "ls-files", "-v", "-z");
    if (index.split("\0").some((entry) => entry && !entry.startsWith("H "))) return "pending";
    if (
      await git(
        deps,
        child.path,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.fileMode=true",
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored",
        "--ignore-submodules=none",
        "-z",
      )
    )
      return "pending";
    const checked = await findChild(deps, intent);
    if (!checked || !sameHost(child, checked) || checked.childCount !== 0) return "pending";
    const finalTerminals = await listTerminals(deps, checked, cwd);
    if (finalTerminals.totalCount || finalTerminals.visualLayouts?.length) return "pending";
    const branch = await branchEvidence(deps, intent, receipt, base);
    let recorded = await readRecord(dir, branchEvidenceFile, branchEvidenceSchema);
    if (!recorded && branch) {
      if (!(await saveRecord(dir, branchEvidenceFile, branch))) return "pending";
      recorded = branch;
    }
    const deleteBranch = branch && recorded && isDeepStrictEqual(branch, recorded);
    if (!previouslyRequested && !(await saveRecord(dir, removalFile, true))) return "pending";
    await orca(
      deps,
      cwd,
      z.object({ removed: z.literal(true) }),
      "worktree",
      "rm",
      "--worktree",
      child.selector,
      ...(deleteBranch ? ["--delete-branch"] : []),
    );
    return await finishRemoval(dir, deps, intent, receipt, "removed");
  } catch {
    return "pending";
  } finally {
    lock?.close();
  }
}
