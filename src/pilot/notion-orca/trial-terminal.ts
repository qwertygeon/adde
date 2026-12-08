import { scopePaths, type ScopeProfile } from "./trial-scope-channel.js";
import { scopeToolName } from "./trial-scope-mcp.mjs";
import { execFile } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, lstat, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { buildNotionOrcaWorkerCodexArgs } from "./codex-profile.js";
import { requireIdleTrialStartupTerminal, type TrialWorktree } from "./trial-worktree.js";

const execute = promisify(execFile);
const fixtureNames = ["안내서.md", "help.txt"];
const inventoryCommand = "/mcp verbose";
const preparing = new Set<string>();
const handleSchema = z.string().regex(/^term_[A-Za-z0-9_-]+$/u);
const idSchema = z.string().min(1);
const countSchema = z.number().int().nonnegative();
const workspaceRow = z.object({
  worktreeId: idSchema,
  repoId: idSchema,
  path: z.string(),
  workspaceKind: z.string().optional(),
  isMainWorktree: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  parentWorktreeId: idSchema.nullish(),
  identity: z.object({ key: idSchema }).nullish(),
  address: z.object({ environment: z.string(), worktree: idSchema }).nullable().optional(),
});
const worktreesSchema = z.object({
  worktrees: z.array(workspaceRow),
  totalCount: countSchema,
  truncated: z.boolean(),
});
const terminalBinding = z.object({
  handle: handleSchema,
  executionHostId: z.literal("local"),
  worktreeId: idSchema,
});
const terminalIdentity = terminalBinding.extend({
  incarnationId: idSchema,
});
const terminalLocation = terminalBinding.extend({ worktreePath: z.string() });
const terminalDetails = terminalIdentity.extend({
  worktreePath: z.string(),
  tabId: idSchema,
  leafId: idSchema,
  connected: z.boolean(),
  writable: z.boolean(),
  orphaned: z.boolean().optional(),
  agentIdentity: z.string().optional(),
  agentWait: z.unknown().optional(),
  lastOutputAt: z.union([z.number(), z.iso.datetime()]).nullish(),
});
const terminalScreen = z.object({
  handle: handleSchema,
  status: z.string(),
  source: z.string(),
  tail: z.array(z.string()),
  truncated: z.boolean(),
  limited: z.boolean(),
  draft: z.string().optional(),
});
const agentList = z.object({
  truncated: z.boolean(),
  totalCount: countSchema.optional(),
  agents: z.array(
    z.object({
      kind: z.string(),
      agent: z.string().nullish(),
      paneKey: idSchema,
      worktreeId: idSchema,
      state: z.string(),
    }),
  ),
});
const terminalList = z.object({
  totalCount: countSchema,
  truncated: z.boolean(),
  terminals: z.array(terminalLocation),
  visualLayouts: z.array(z.unknown()).optional(),
});

type TerminalIdentity = z.infer<typeof terminalIdentity>;
type TerminalDetails = z.infer<typeof terminalDetails>;
type RunOptions = { cwd: string; env?: NodeJS.ProcessEnv };

export interface TrialTerminalDependencies {
  run: (file: string, args: string[], options: RunOptions) => Promise<string>;
  wait: (milliseconds: number) => Promise<void>;
  orca: string;
  codex: string | undefined;
  codexHome: string;
  home: string;
}

export type NotionTrialHost = TrialWorktree;

export interface PrepareTrialTerminalOptions {
  /** The temporary Git worktree acquired for this trial. */
  host: NotionTrialHost;
  /** After a historical closure, any remaining terminal prevents recovery. */
  requireEmptyHost?: boolean;
  /** Persist the create reservation before making the effectful Orca call. */
  beforeCreate?: (account: string) => Promise<void>;
  recordStartupClose?: (phase: "requested" | "verified") => Promise<void>;
  onCreated?: (handle: string, incarnationId: string) => void | Promise<void>;
  /** Supply both values from the terminal receipt for this fixture, host and attempt. */
  resumeHandle?: string;
  resumeIncarnationId?: string;
  /** Read the already verified MCP screen without issuing terminal inputs during dispatch reconciliation. */
  requireVerifiedInventory?: boolean;
  dependencies?: TrialTerminalDependencies;
  scope?: ScopeProfile;
  onVerifiedProfile?: (proof: {
    providerAccount: string;
    effectivePermissions: string;
  }) => Promise<void>;
}

type TerminalFailure =
  "orca-rejected" | "orca-response-unavailable" | "receipt-invalid" | "pty-stop-unconfirmed";
export class TrialTerminalError extends Error {
  constructor(
    readonly stage: string,
    message: string,
    readonly reason?: TerminalFailure,
  ) {
    super(message);
    this.name = "TrialTerminalError";
  }
}

class TerminalCheckError extends Error {
  constructor(
    message?: string,
    readonly reason?: TerminalFailure,
  ) {
    super(message);
  }
}

const runCommand: TrialTerminalDependencies["run"] = async (file, args, options) => {
  const { stdout } = await execute(file, args, { ...options, timeout: 12_000, maxBuffer: 2 ** 20 });
  return stdout;
};

function defaultDependencies(): TrialTerminalDependencies {
  const home = homedir();
  return {
    run: runCommand,
    wait: sleep,
    orca: process.env.ORCA_CLI_COMMAND ?? "orca",
    codex: undefined,
    codexHome: process.env.CODEX_HOME ?? join(home, ".codex"),
    home,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TerminalCheckError("Command returned invalid JSON.");
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new TerminalCheckError(message);
  return parsed.data;
}

function requireOwned(stat: Stats): void {
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) {
    throw new TerminalCheckError(
      "The trial fixture must be owned by the current user and protected from other users' writes.",
    );
  }
}

async function checkWorkspace(workspace: string): Promise<void> {
  if (
    !isAbsolute(workspace) ||
    /[\p{Cc}]/u.test(workspace) ||
    (await realpath(workspace)) !== workspace
  ) {
    throw new TerminalCheckError("The trial fixture path must be absolute and canonical.");
  }
  const folder = await lstat(workspace);
  requireOwned(folder);
  const names = await readdir(workspace);
  if (
    !folder.isDirectory() ||
    names.length !== fixtureNames.length ||
    !fixtureNames.every((name) => names.some((entry) => entry.normalize("NFC") === name))
  ) {
    throw new TerminalCheckError("The trial workspace must contain exactly the two fixture files.");
  }
  for (const name of names) {
    const stat = await lstat(join(workspace, name));
    requireOwned(stat);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new TerminalCheckError("The trial fixtures must be regular files without links.");
    }
  }
}

async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function checkCodexConfig(path: string, hash: Hash, required = false): Promise<void> {
  const stat = await optionalStat(path);
  if (stat === undefined && !required) return;
  if (!stat?.isFile() || stat.size > 2 ** 20) {
    throw new TerminalCheckError("Unable to preflight the Codex configuration.");
  }
  const content = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
  hash.update(JSON.stringify([path, content]));
  // Expand ASCII Unicode escapes so quoted TOML keys cannot conceal the legacy mode.
  const decodedAscii = content.replace(
    /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/gu,
    (escape, short: string | undefined, long: string | undefined) => {
      const code = Number.parseInt(short ?? long ?? "", 16);
      return code <= 0x7f ? String.fromCharCode(code) : escape;
    },
  );
  if (decodedAscii.includes("sandbox_mode")) {
    throw new TerminalCheckError(
      "Resolve the legacy or ambiguous Codex sandbox configuration before the trial.",
    );
  }
}

async function preflightConfig(home: string, workspace: string) {
  if (!isAbsolute(home)) throw new TerminalCheckError("The active CODEX_HOME must be absolute.");
  const account = await realpath(home);
  const hash = createHash("sha256");
  await checkCodexConfig(join(account, "config.toml"), hash, true);
  for (const name of (await readdir(account)).sort()) {
    if (name.endsWith(".config.toml")) await checkCodexConfig(join(account, name), hash);
  }
  await checkCodexConfig("/etc/codex/config.toml", hash);
  // Keep the fixture outside repositories and inspect any discovered parent config layer.
  for (let folder = workspace; ; folder = dirname(folder)) {
    if (await optionalStat(join(folder, ".git"))) {
      throw new TerminalCheckError("The trial fixture must be outside Git worktrees.");
    }
    await checkCodexConfig(join(folder, ".codex", "config.toml"), hash);
    if (dirname(folder) === folder) break;
  }
  return { account, fingerprint: hash.digest("hex") };
}

async function findCodex(cwd: string, deps: TrialTerminalDependencies): Promise<string> {
  let codex: string;
  try {
    codex = deps.codex ?? (await deps.run("/usr/bin/which", ["codex"], { cwd })).trim();
    if (!isAbsolute(codex) || /\p{Cc}/u.test(codex)) throw new TerminalCheckError();
    await access(codex, constants.X_OK);
  } catch {
    throw new TerminalCheckError("Unable to locate an executable Codex CLI for the trial.");
  }
  return codex;
}

function quoteShell(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

function launchEnvironment(home: string, account: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    CODEX_HOME: account,
    PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
  };
}

async function callOrca<T>(
  deps: TrialTerminalDependencies,
  cwd: string,
  schema: z.ZodType<T>,
  ...args: string[]
): Promise<T> {
  const operation = args.slice(0, 2).join(" ");
  let output: string;
  try {
    output = await deps.run(deps.orca, args.concat("--environment", "local", "--json"), { cwd });
  } catch (error) {
    let rejected = false;
    if (
      error &&
      typeof error === "object" &&
      "stdout" in error &&
      typeof error.stdout === "string"
    ) {
      try {
        rejected = JSON.parse(error.stdout)?.ok === false;
      } catch {
        /* A lost or malformed reply is ambiguous. */
      }
    }
    throw new TerminalCheckError(
      `Orca ${operation} did not return success. Inspect the original operation.`,
      rejected ? "orca-rejected" : "orca-response-unavailable",
    );
  }
  try {
    const raw = parseJson(output);
    if (raw && typeof raw === "object" && "ok" in raw && raw.ok === false)
      throw new TerminalCheckError("Orca rejected the operation.", "orca-rejected");
    return z.object({ ok: z.literal(true), result: schema }).parse(raw).result;
  } catch (error) {
    if (error instanceof TerminalCheckError && error.reason) throw error;
    throw new TerminalCheckError(
      `Orca ${operation} returned an unverified receipt.`,
      "receipt-invalid",
    );
  }
}

async function requireHost(deps: TrialTerminalDependencies, host: NotionTrialHost) {
  const call = <T>(schema: z.ZodType<T>, ...args: string[]) =>
    callOrca(deps, host.path, schema, ...args);
  let listing = await call(worktreesSchema, "worktree", "ps");
  if (listing.truncated && listing.totalCount > 0) {
    listing = await call(worktreesSchema, "worktree", "ps", "--limit", String(listing.totalCount));
  }
  if (listing.truncated || listing.worktrees.length !== listing.totalCount) {
    throw new TerminalCheckError("Orca workspace inventory is incomplete.");
  }
  const matching = listing.worktrees.filter(
    (row) =>
      row.path === host.path ||
      row.worktreeId === host.id ||
      (row.address?.environment === "local" && row.address.worktree === host.selector),
  );
  const [row] = matching;
  if (
    matching.length !== 1 ||
    row?.workspaceKind !== "git" ||
    row.isMainWorktree !== false ||
    row.isArchived !== false ||
    row.path !== host.path ||
    row.worktreeId !== host.id ||
    row.worktreeId !== `${row.repoId}::${row.path}` ||
    !row.parentWorktreeId?.startsWith(`${row.repoId}::/`) ||
    row.parentWorktreeId === host.id ||
    row.address?.environment !== "local" ||
    row.address.worktree !== host.selector ||
    (host.selector !== `id:${host.id}` &&
      !(row.identity && host.selector === `identity:${row.identity.key}`))
  ) {
    throw new TerminalCheckError("Unable to verify the exact local Orca trial worktree.");
  }
}

async function checkHostPath(host: NotionTrialHost, fixture?: string): Promise<void> {
  if (
    host.path === fixture ||
    !isAbsolute(host.path) ||
    /\p{Cc}/u.test(host.path) ||
    (await realpath(host.path)) !== host.path ||
    !(await optionalStat(join(host.path, ".git")))?.isFile()
  ) {
    throw new TerminalCheckError(
      "The trial host must be a canonical Git child worktree separate from the fixture.",
    );
  }
}

function shellCommand(
  env: NodeJS.ProcessEnv,
  codex: string,
  workspace: string,
  args: string[],
): string {
  const assignments = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  return [
    `cd ${quoteShell(workspace)} && exec /usr/bin/env -i`,
    ...assignments.concat(codex, "--cd", workspace, ...args).map(quoteShell),
  ].join(" ");
}

function composer(lines: string[]): string | undefined {
  const last = lines.findLast((line) => line === "›" || line.startsWith("› "));
  return last?.replace(/^› +/u, "› ");
}

function emptyComposer(lines: string[]): boolean {
  const line = composer(lines);
  return line === "›" || line === "› Ask Codex to do anything";
}

function cleanInventory(lines: string[], expected: ReadonlySet<string>, scope?: string): boolean {
  const start = lines.lastIndexOf("/mcp");
  if (start < 0 || !/^🔌 +MCP Tools$/u.test(lines[start + 1] ?? "")) return false;
  const end = lines.findIndex(
    (line, index) => index > start && (line === "›" || line.startsWith("› ")),
  );
  if (scope) {
    if (end < 0) return false;
    const seen = new Set<string>();
    let i = start + 2;
    while (i < end) {
      const heading = /^• ([A-Za-z0-9_-]+): (connected \(1 tool\)|disabled \(0 tools\))$/u.exec(
        lines[i++] ?? "",
      );
      const name = heading?.[1];
      if (
        !name ||
        seen.has(name) ||
        (name !== scope && !expected.has(name)) ||
        (name === scope) !== (heading?.[2] === "connected (1 tool)")
      )
        return false;
      seen.add(name);
      if (
        !/^• Auth: (Unsupported|Not logged in|Unknown|Bearer token|OAuth)$/u.test(
          lines[i++] ?? "",
        ) ||
        lines[i++] !== "• Tools: " + (name === scope ? scopeToolName : "(none)") ||
        lines[i++] !== "• Resources: (none)" ||
        lines[i++] !== "• Resource templates: (none)"
      )
        return false;
    }
    return seen.has(scope) && seen.size === expected.size + 1;
  }
  if (end < 0 || lines[start + 2] !== "• No MCP tools available.") return false;

  const names = new Set<string>();
  for (const line of lines.slice(start + 3, end)) {
    const name = /^• ([A-Za-z0-9_-]+): disabled \(0 tools\)$/u.exec(line)?.[1];
    if (name !== undefined && !names.has(name) && expected.has(name)) {
      names.add(name);
    } else if (
      names.size === 0 ||
      !/^• (?:Auth: (?:Unsupported|Not logged in|Unknown|Bearer token|OAuth)|(?:Tools|Resources|Resource templates): \(none\))$/u.test(
        line,
      )
    ) {
      return false;
    }
  }
  return names.size === expected.size;
}

async function showTerminal(deps: TrialTerminalDependencies, workspace: string, handle: string) {
  const details = await callOrca(
    deps,
    workspace,
    z.object({ terminal: terminalDetails }),
    "terminal",
    "show",
    "--terminal",
    handle,
  );
  return details.terminal;
}

async function listHostTerminals(
  deps: TrialTerminalDependencies,
  host: NotionTrialHost,
  layouts = false,
) {
  const { terminals, totalCount, truncated, visualLayouts } = await callOrca(
    deps,
    host.path,
    terminalList,
    "terminal",
    "list",
    "--worktree",
    host.selector,
    ...(layouts ? ["--include-visual-layouts"] : []),
  );
  if (
    truncated ||
    (layouts && visualLayouts?.length) ||
    terminals.length !== totalCount ||
    terminals.some(
      (terminal) => terminal.worktreeId !== host.id || terminal.worktreePath !== host.path,
    )
  ) {
    throw new TerminalCheckError(
      "Orca did not return a complete terminal list for the trial worktree.",
    );
  }
  return terminals;
}

export async function requireEmptyTrialHost(host: NotionTrialHost, deps = defaultDependencies()) {
  if ((await listHostTerminals(deps, host, true)).length)
    throw new TerminalCheckError("The original trial child has another terminal.");
  const { agents, truncated, totalCount } = await callOrca(
    deps,
    host.path,
    agentList,
    "agent",
    "list",
    "--worktree",
    host.selector,
  );
  if (truncated || agents.length || (totalCount !== undefined && totalCount !== agents.length))
    throw new TerminalCheckError("The original trial child has no verified empty agent inventory.");
}

async function showHostTerminal(
  deps: TrialTerminalDependencies,
  host: NotionTrialHost,
  handle: string,
) {
  const terminal = await showTerminal(deps, host.path, handle);
  if (
    terminal.handle !== handle ||
    terminal.worktreeId !== host.id ||
    terminal.worktreePath !== host.path ||
    terminal.orphaned
  ) {
    throw new TerminalCheckError(
      "Orca did not verify the recorded terminal in the trial worktree.",
    );
  }
  return terminal;
}

async function closeHostTerminal(
  deps: TrialTerminalDependencies,
  host: NotionTrialHost,
  terminal: TerminalDetails,
  requireKilled = false,
): Promise<void> {
  const { close } = await callOrca(
    deps,
    host.path,
    z.object({
      close: z.object({
        handle: handleSchema,
        tabId: idSchema,
        ptyKilled: z.boolean(),
        ptyStopVerdict: z.string().optional(),
      }),
    }),
    "terminal",
    "close",
    "--terminal",
    terminal.handle,
  );
  if (
    close.handle !== terminal.handle ||
    close.tabId !== terminal.tabId ||
    (requireKilled && !close.ptyKilled) ||
    close.ptyStopVerdict !== undefined
  ) {
    throw new TerminalCheckError(
      "Orca did not confirm closure of the recorded terminal.",
      "pty-stop-unconfirmed",
    );
  }
  if ((await listHostTerminals(deps, host)).length !== 0) {
    throw new TerminalCheckError(
      "Orca did not verify that the trial worktree is empty after closure.",
    );
  }
}

async function observedCodexState(
  deps: TrialTerminalDependencies,
  workspace: string,
  selector: string,
  terminal: TerminalDetails,
): Promise<string | undefined> {
  const { agents, truncated } = await callOrca(
    deps,
    workspace,
    agentList,
    "agent",
    "list",
    "--worktree",
    selector,
  );
  const paneKey = `${terminal.tabId}:${terminal.leafId}`;
  const matches = agents.filter(
    (row) => row.worktreeId === terminal.worktreeId && row.paneKey === paneKey,
  );
  const [agent] = matches;
  if (!truncated && matches.length === 1 && agent?.kind === "terminal" && agent.agent === "codex") {
    return agent.state;
  }
}

async function recognizedCodex(
  deps: TrialTerminalDependencies,
  workspace: string,
  selector: string,
  terminal: TerminalDetails,
): Promise<boolean> {
  if (terminal.agentIdentity === "codex") return true;
  const state = await observedCodexState(deps, workspace, selector, terminal);
  return state !== undefined && state !== "working" && state !== "blocked";
}

async function readTerminalScreen(
  deps: TrialTerminalDependencies,
  workspace: string,
  handle: string,
) {
  const { terminal } = await callOrca(
    deps,
    workspace,
    z.object({ terminal: terminalScreen }),
    "terminal",
    "read",
    "--terminal",
    handle,
    "--screen",
    "--limit",
    "250",
  );
  if (terminal.handle !== handle || terminal.status !== "running") {
    throw new TerminalCheckError("Orca trial terminal is no longer running.");
  }
  return terminal;
}

function completeScreenLines(screen: z.infer<typeof terminalScreen>): string[] | undefined {
  if (screen.source !== "screen" || screen.truncated || screen.limited) return undefined;
  return screen.tail.map((line) => stripVTControlCharacters(line).trim()).filter(Boolean);
}

async function waitForScreen<T>(
  deps: TrialTerminalDependencies,
  workspace: string,
  selector: string,
  terminal: TerminalIdentity,
  inspect: (lines: string[], draft: string | undefined) => T | undefined,
  phase: string,
): Promise<T> {
  const deadline = performance.now() + 15_000;
  for (let attempt = 0; attempt < 30 && performance.now() < deadline; attempt += 1) {
    const current = await showTerminal(deps, workspace, terminal.handle);
    if (
      current.handle !== terminal.handle ||
      current.incarnationId !== terminal.incarnationId ||
      current.worktreeId !== terminal.worktreeId ||
      current.worktreePath !== workspace ||
      current.orphaned ||
      !current.connected ||
      !current.writable ||
      (current.agentIdentity !== undefined && current.agentIdentity !== "codex")
    ) {
      throw new TerminalCheckError("Orca trial terminal identity or connection changed.");
    }
    if (current.agentWait == null) {
      const screen = await readTerminalScreen(deps, workspace, terminal.handle);
      const lines = completeScreenLines(screen);
      if (lines !== undefined) {
        const value = inspect(lines, screen.draft);
        if (value !== undefined && (await recognizedCodex(deps, workspace, selector, current)))
          return value;
      }
    }
    await deps.wait(400);
  }
  throw new TerminalCheckError(`Unable to verify ${phase} in the original Orca trial terminal.`);
}

async function sendLocalInput(
  deps: TrialTerminalDependencies,
  workspace: string,
  handle: string,
  ...input: string[]
): Promise<void> {
  const receipt = await callOrca(
    deps,
    workspace,
    z.object({
      send: z.object({
        handle: handleSchema,
        accepted: z.literal(true),
        bytesWritten: z.number().positive(),
      }),
    }),
    "terminal",
    "send",
    "--terminal",
    handle,
    ...input,
  );
  if (receipt.send.handle !== handle)
    throw new TerminalCheckError("Orca input receipt named a different terminal.");
}

async function atStage<T>(stage: string, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof TrialTerminalError) throw error;
    const message =
      error instanceof TerminalCheckError ? error.message : "Trial preparation failed.";
    throw new TrialTerminalError(
      stage,
      message,
      error instanceof TerminalCheckError ? error.reason : undefined,
    );
  }
}

function initialComposer(lines: string[], draft: string | undefined): boolean {
  return (
    !draft &&
    emptyComposer(lines) &&
    lines.some((line) => /^(?:│ +)?>_ OpenAI Codex(?: \(v[^()]+\))?(?: +│)?$/u.test(line)) &&
    !lines.some(
      (line) => line.includes("MCP inventory") || line === "/mcp" || /MCP Tools$/u.test(line),
    )
  );
}

function inventoryDraft(lines: string[], draft: string | undefined): boolean {
  const last = composer(lines);
  if (last === `› ${inventoryCommand}`) return draft === undefined || draft === inventoryCommand;
  // Codex can render the slash argument separately from its command chip and input gutter.
  return (
    draft === inventoryCommand &&
    (last === "› verbose" || (last === "›" && lines.includes("› verbose")))
  );
}

async function controllerInventory(
  codex: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
  deps: TrialTerminalDependencies,
) {
  let output: string;
  try {
    output = await deps.run(codex, ["mcp", "list", "--json"], { cwd: workspace, env });
  } catch {
    throw new TerminalCheckError("Unable to read the controller's Codex MCP inventory.");
  }
  return parse(
    z.array(z.object({ name: z.string() })),
    parseJson(output),
    "Codex returned an unverified MCP inventory.",
  ).map(({ name }) => name);
}

async function prepare(
  workspace: string,
  deps: TrialTerminalDependencies,
  options: PrepareTrialTerminalOptions,
): Promise<string> {
  const { host, resumeHandle, resumeIncarnationId } = options;
  if (
    (resumeHandle === undefined) !== (resumeIncarnationId === undefined) ||
    (options.requireVerifiedInventory && !resumeHandle)
  ) {
    throw new TrialTerminalError(
      "terminal-resume",
      "Resuming requires the recorded Orca terminal handle and incarnation.",
    );
  }
  await atStage("fixture", () => checkWorkspace(workspace));
  await atStage("workspace", () => checkHostPath(host, workspace));
  const { env, codex, mcpNames, command, config } = await atStage("codex-preflight", async () => {
    const config = await preflightConfig(deps.codexHome, workspace);
    const codex = await findCodex(workspace, deps);
    const env = launchEnvironment(deps.home, config.account);
    const mcpNames = await controllerInventory(codex, workspace, env, deps);
    const command = shellCommand(
      env,
      codex,
      workspace,
      buildNotionOrcaWorkerCodexArgs(mcpNames, options.scope),
    );
    return { env, codex, mcpNames, command, config };
  });
  await atStage("workspace", () => requireHost(deps, host));

  const requireOnlyTrialTerminal = async (handle: string) => {
    const terminals = await listHostTerminals(deps, host);
    if (terminals.length !== 1 || terminals[0]?.handle !== handle) {
      throw new TerminalCheckError(
        "Orca did not verify the trial worktree has exactly the recorded terminal.",
      );
    }
  };

  async function resumeTerminal() {
    return atStage("terminal-resume", async () => {
      const handle = parse(
        handleSchema,
        resumeHandle,
        "The recorded Orca terminal handle is invalid.",
      );
      const incarnationId = parse(
        idSchema,
        resumeIncarnationId,
        "The recorded Orca terminal incarnation is invalid.",
      );
      await requireOnlyTrialTerminal(handle);
      const existing = await showHostTerminal(deps, host, handle);
      if (existing.incarnationId !== incarnationId) {
        throw new TerminalCheckError("The recorded Orca trial terminal was replaced.");
      }
      return existing;
    });
  }
  async function createTerminal() {
    await atStage("terminal-preflight", async () => {
      await checkWorkspace(workspace);
      const checked = await preflightConfig(deps.codexHome, workspace);
      if (checked.account !== config.account || checked.fingerprint !== config.fingerprint) {
        throw new TerminalCheckError(
          "The active Codex configuration changed during trial preparation.",
        );
      }
      const currentMcpNames = await controllerInventory(codex, workspace, env, deps);
      if (JSON.stringify(currentMcpNames.sort()) !== JSON.stringify(mcpNames.sort())) {
        throw new TerminalCheckError(
          "The controller's Codex MCP inventory changed before startup.",
        );
      }
    });
    await atStage("startup-terminal-check", async () => {
      const before = await listHostTerminals(deps, host);
      if (before.length !== 0) {
        const [startup] = before;
        if (
          options.requireEmptyHost ||
          before.length !== 1 ||
          !startup ||
          startup.handle !== host.startupTerminalHandle
        ) {
          throw new TerminalCheckError("The trial worktree already has an unverified terminal.");
        }
        const shell = await showHostTerminal(deps, host, startup.handle);
        if (shell.incarnationId !== host.startupTerminalIncarnationId) {
          throw new TerminalCheckError("The recorded startup terminal was replaced.");
        }
        try {
          await requireIdleTrialStartupTerminal(host, {
            orca: deps.orca,
            run: (file, args, cwd) => deps.run(file, args, { cwd }),
          });
        } catch {
          throw new TerminalCheckError(
            "Unable to verify the recorded startup terminal is untouched.",
          );
        }
        await atStage("startup-terminal-close", async () => {
          await options.recordStartupClose?.("requested");
          await closeHostTerminal(deps, host, shell, true);
          await options.recordStartupClose?.("verified");
        });
      }
    });
    await atStage("terminal-inventory", () => requireEmptyTrialHost(host, deps));
    await atStage("terminal-create-reservation", async () =>
      options.beforeCreate?.(config.account),
    );
    return atStage("terminal-create", async () => {
      const { terminal } = await callOrca(
        deps,
        host.path,
        z.object({ terminal: terminalIdentity }),
        "terminal",
        "create",
        "--worktree",
        host.selector,
        "--title",
        "ADDE trial worker",
        "--command",
        command,
      );
      if (terminal.worktreeId !== host.id)
        throw new TerminalCheckError("Orca created the terminal in a different worktree.");
      return terminal;
    });
  }
  const terminal = resumeHandle === undefined ? await createTerminal() : await resumeTerminal();
  if (resumeHandle === undefined && options.onCreated) {
    const onCreated = options.onCreated;
    await atStage("terminal-receipt", async () =>
      onCreated(terminal.handle, terminal.incarnationId),
    );
  }

  const expected = new Set(["codex_tui", ...mcpNames]);
  const inventoryIsClean = (lines: string[], draft: string | undefined) =>
    !draft &&
    emptyComposer(lines) &&
    cleanInventory(lines, expected, options.scope && scopePaths(options.scope).name);
  const check = <T>(
    phase: string,
    inspect: (lines: string[], draft: string | undefined) => T | undefined,
  ) => waitForScreen(deps, host.path, host.selector, terminal, inspect, phase);

  await atStage("terminal-readiness", async () => {
    const state = await check("an idle Codex composer or its MCP inventory", (lines, draft) => {
      if (resumeHandle !== undefined) {
        if (inventoryIsClean(lines, draft)) return "verified";
        if (options.requireVerifiedInventory) return undefined;
        if (inventoryDraft(lines, draft)) return "draft";
      }
      if (initialComposer(lines, draft)) return "idle";
      return undefined;
    });
    await requireOnlyTrialTerminal(terminal.handle);
    if (state === "verified") return;

    // Text and Enter are separate raw input operations, with the exact draft checked between them.
    if (state === "idle") {
      await atStage("mcp-command-text", () =>
        sendLocalInput(deps, host.path, terminal.handle, "--text", inventoryCommand),
      );
      await atStage("mcp-command-draft", () =>
        check(
          "the local MCP inventory command draft",
          (lines, draft) => inventoryDraft(lines, draft) || undefined,
        ),
      );
    }
    await atStage("mcp-command-enter", () =>
      sendLocalInput(deps, host.path, terminal.handle, "--enter"),
    );
    await atStage("mcp-inventory", async () => {
      await check(
        "the complete disabled MCP inventory",
        (lines, draft) => inventoryIsClean(lines, draft) || undefined,
      );
      await requireOnlyTrialTerminal(terminal.handle);
    });
  });
  await atStage("fixture", () => checkWorkspace(workspace));
  if (options.onVerifiedProfile)
    await options.onVerifiedProfile({
      providerAccount: createHash("sha256").update(config.account).digest("hex"),
      effectivePermissions: createHash("sha256")
        .update(
          JSON.stringify([
            config.fingerprint,
            buildNotionOrcaWorkerCodexArgs(mcpNames, options.scope),
          ]),
        )
        .digest("hex"),
    });
  return terminal.handle;
}

/** Start or resume the trial's restricted Codex terminal in its reserved Orca worktree. */
export async function prepareTrialTerminal(
  workspace: string,
  options: PrepareTrialTerminalOptions,
): Promise<string> {
  const reservations = [resolve(workspace), resolve(options.host.path)];
  if (reservations.some((path) => preparing.has(path)))
    throw new TrialTerminalError("workspace", "This trial fixture or host is already reserved.");
  for (const path of reservations) preparing.add(path);
  try {
    return await prepare(workspace, options.dependencies ?? defaultDependencies(), options);
  } finally {
    for (const path of reservations) preparing.delete(path);
  }
}

function idleWorkerIdentity(terminal: TerminalDetails, incarnationId: string): boolean {
  return (
    terminal.incarnationId === incarnationId &&
    terminal.connected &&
    terminal.writable &&
    terminal.agentWait == null &&
    (terminal.agentIdentity === undefined || terminal.agentIdentity === "codex") &&
    terminal.lastOutputAt != null
  );
}

/** Close the recorded trial terminal and verify the reserved worktree has no terminals. */
export async function closeTrialTerminal(
  host: NotionTrialHost,
  handle: string,
  incarnationId: string,
  dependencies: TrialTerminalDependencies = defaultDependencies(),
): Promise<void> {
  await atStage("terminal-close", async () => {
    parse(handleSchema, handle, "The recorded Orca terminal handle is invalid.");
    parse(idSchema, incarnationId, "The recorded Orca terminal incarnation is invalid.");
    await checkHostPath(host);
    await requireHost(dependencies, host);
    const terminals = await listHostTerminals(dependencies, host);
    if (terminals.length === 0) return;
    if (terminals.length !== 1 || terminals[0]?.handle !== handle) {
      throw new TerminalCheckError("Orca did not verify the recorded terminal is the only one.");
    }
    const terminal = await showHostTerminal(dependencies, host, handle);
    if (!idleWorkerIdentity(terminal, incarnationId)) {
      throw new TerminalCheckError(
        "Orca did not verify the recorded terminal is unchanged and available.",
      );
    }
    const screen = await readTerminalScreen(dependencies, host.path, handle);
    const lines = completeScreenLines(screen);
    if (!lines || screen.draft || !emptyComposer(lines)) {
      throw new TerminalCheckError(
        "Orca did not verify an empty composer in the recorded terminal.",
      );
    }
    const state = await observedCodexState(dependencies, host.path, host.selector, terminal);
    if (state !== "idle" && state !== "done") {
      throw new TerminalCheckError("Orca did not verify the recorded Codex pane is idle or done.");
    }
    const current = await showHostTerminal(dependencies, host, handle);
    if (
      !idleWorkerIdentity(current, incarnationId) ||
      current.tabId !== terminal.tabId ||
      current.leafId !== terminal.leafId ||
      current.lastOutputAt !== terminal.lastOutputAt
    ) {
      throw new TerminalCheckError("The recorded terminal changed before closure.");
    }
    await closeHostTerminal(dependencies, host, current);
  });
}
