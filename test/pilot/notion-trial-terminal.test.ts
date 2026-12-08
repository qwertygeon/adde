import { scopePaths } from "../../src/pilot/notion-orca/trial-scope-channel.js";
import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNotionOrcaWorkerCodexArgs } from "../../src/pilot/notion-orca/codex-profile.js";
import {
  closeTrialTerminal,
  prepareTrialTerminal,
  type NotionTrialHost,
  type TrialTerminalDependencies,
} from "../../src/pilot/notion-orca/trial-terminal.js";

const handle = "term_new-trial";
const incarnationId = "worker-incarnation";
const otherHandle = "term_other";
const startupHandle = "term_trial-shell";
const startupIncarnationId = "startup-incarnation";
const startupLastOutputAt = 1000;
const repoId = "repo-trial";
const inventoryNames = ["clickup", "notion"];
const blankComposer = "  › Ask Codex to do anything";
const opening = ["  >_ OpenAI Codex (v0.172.0)", "", blankComposer];
const inventory = [
  "/mcp",
  "",
  "🔌  MCP Tools",
  "",
  "  • No MCP tools available.",
  "",
  ...["clickup", "codex_tui", "notion"].flatMap((name) => [
    `  • ${name}: disabled (0 tools)`,
    "    • Auth: Unsupported",
    "    • Tools: (none)",
    "    • Resources: (none)",
    "    • Resource templates: (none)",
    "",
  ]),
  blankComposer,
];

type Frame = {
  tail: string[];
  source?: string;
  limited?: boolean;
  truncated?: boolean;
  draft?: string;
};

let root: string;
let workspace: string;
let account: string;
let host: NotionTrialHost;

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    lstat: (path: string) => {
      // Emulate external fixture ancestry while the test's own files stay in the checkout.
      if (
        (path.endsWith(`${sep}.git`) ||
          path === "/etc/codex/config.toml" ||
          path.endsWith(`${sep}.codex${sep}config.toml`)) &&
        !path.startsWith(`${root}${sep}`)
      ) {
        throw Object.assign(new Error("Absent in the fixture's external ancestry"), {
          code: "ENOENT",
        });
      }
      return fs.lstat(path);
    },
  };
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(process.cwd(), "node_modules", ".adde-trial-unit-")));
  workspace = join(root, "trial ' fixture $");
  account = join(root, "active ' account");
  const hostPath = join(root, "git host");
  const hostId = `${repoId}::${hostPath}`;
  host = { path: hostPath, id: hostId, selector: `id:${hostId}` };
  await mkdir(workspace);
  await mkdir(account);
  await mkdir(host.path);
  await writeFile(join(host.path, ".git"), "gitdir: fixture-only\n");
  await writeFile(join(workspace, "안내서.md"), "guide fixture");
  await writeFile(join(workspace, "help.txt"), "help fixture");
  await writeFile(join(account, "config.toml"), 'model = "fixture"\n');
});

afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

const receipt = (body: unknown) => JSON.stringify({ ok: true, result: body });

function fakeOrca({
  codex = process.execPath,
  registered = true,
  mainWorktree = false,
  archivedWorktree = false,
  unrelatedParent = false,
  environment = "local",
  live = false,
  existingTerminal = false,
  duplicateAfterCreate = false,
  duplicateAddress = false,
  mismatchedAddress = false,
  truncatedWorktrees = false,
  fallbackAgent = false,
  wrongPane = false,
  agentState = "done",
  waitingForUser = false,
  closingDrift,
  createdInWrongWorkspace = false,
  wrongTerminalListLocation = false,
  wrongTerminalShowLocation = false,
  changeIncarnation = false,
  failCreate = false,
  failClose = false,
  ptyKilled = true,
  keepTerminalAfterClose = false,
  startup = false,
  startupHasOutput = false,
  startupOutputChanged = false,
  initial = { tail: opening },
  pasted = { tail: [">_ OpenAI Codex", "  › verbose", "  ›"], draft: "/mcp verbose" },
  result = { tail: inventory },
  startWith = "opening",
}: {
  codex?: string;
  registered?: boolean;
  mainWorktree?: boolean;
  archivedWorktree?: boolean;
  unrelatedParent?: boolean;
  environment?: string;
  live?: boolean;
  existingTerminal?: boolean;
  duplicateAfterCreate?: boolean;
  duplicateAddress?: boolean;
  mismatchedAddress?: boolean;
  truncatedWorktrees?: boolean;
  fallbackAgent?: boolean;
  wrongPane?: boolean;
  agentState?: string;
  waitingForUser?: boolean;
  closingDrift?: "incarnation" | "pane" | "output" | "wait";
  createdInWrongWorkspace?: boolean;
  wrongTerminalListLocation?: boolean;
  wrongTerminalShowLocation?: boolean;
  changeIncarnation?: boolean;
  failCreate?: boolean;
  failClose?: boolean;
  ptyKilled?: boolean;
  keepTerminalAfterClose?: boolean;
  startup?: boolean;
  startupHasOutput?: boolean;
  startupOutputChanged?: boolean;
  initial?: Frame;
  pasted?: Frame;
  result?: Frame;
  startWith?: "opening" | "pasted" | "verified";
} = {}) {
  const { id: worktreeId, selector } = host;
  const row = {
    repoId,
    worktreeId,
    path: host.path,
    workspaceKind: "git",
    isMainWorktree: mainWorktree,
    isArchived: archivedWorktree,
    parentWorktreeId: `${unrelatedParent ? "unrelated-repo" : repoId}::${join(root, "parent")}`,
    address: { environment, worktree: mismatchedAddress ? "id:elsewhere" : selector },
  };
  const terminal = { handle, executionHostId: "local", worktreeId, incarnationId };
  const startupTerminal = {
    ...terminal,
    handle: startupHandle,
    incarnationId: startupIncarnationId,
  };
  let frame = { opening: initial, pasted, verified: result }[startWith];
  let shows = 0;
  const calls: string[][] = [];
  const run = vi.fn<TrialTerminalDependencies["run"]>(async (file, args, options) => {
    if (file === codex) {
      expect(options.cwd).toBe(workspace);
      expect(args).toEqual(["mcp", "list", "--json"]);
      expect(options.env).toMatchObject({
        CODEX_HOME: account,
        HOME: root,
        TERM: "xterm-256color",
      });
      expect(Object.keys(options.env ?? {}).sort()).toEqual([
        "CODEX_HOME",
        "HOME",
        "LANG",
        "PATH",
        "TERM",
      ]);
      return JSON.stringify(inventoryNames.map((name) => ({ name })));
    }
    expect(file).toBe("mock-orca");
    expect(options.cwd).toBe(host.path);
    expect(args.slice(-3)).toEqual(["--environment", "local", "--json"]);
    const command = args.slice(0, -3);
    calls.push(command);
    switch (command.slice(0, 2).join(" ")) {
      case "worktree ps": {
        if (truncatedWorktrees && !command.includes("--limit")) {
          return receipt({ worktrees: [], totalCount: 2, truncated: true });
        }
        const worktrees = registered ? [row] : [];
        if (duplicateAddress) worktrees.push(row);
        if (truncatedWorktrees) {
          const path = join(root, "unrelated");
          const id = `${repoId}::${path}`;
          worktrees.push({
            ...row,
            path,
            worktreeId: id,
            address: { environment, worktree: `id:${id}` },
          });
        }
        return receipt({ worktrees, totalCount: worktrees.length, truncated: false });
      }
      case "terminal list": {
        expect(command).toEqual(
          command.includes("--include-visual-layouts")
            ? ["terminal", "list", "--worktree", selector, "--include-visual-layouts"]
            : ["terminal", "list", "--worktree", selector],
        );
        const location = {
          ...(startup ? startupTerminal : terminal),
          worktreePath: wrongTerminalListLocation ? workspace : host.path,
        };
        const terminals = live || startup ? [location] : [];
        if (existingTerminal || (live && duplicateAfterCreate))
          terminals.push({ ...location, handle: otherHandle });
        return receipt({ terminals, totalCount: terminals.length, truncated: false });
      }
      case "terminal create":
        expect(command.slice(2, 4)).toEqual(["--worktree", selector]);
        expect(startup).toBe(false);
        live = true;
        if (failCreate) throw new Error("secret token in an ambiguous CLI failure");
        return receipt({
          terminal: createdInWrongWorkspace ? { ...terminal, worktreeId: "wrong" } : terminal,
        });
      case "terminal show": {
        const active = startup ? startupTerminal : terminal;
        const drift = ++shows > 1 ? closingDrift : undefined;
        expect(command).toEqual(["terminal", "show", "--terminal", active.handle]);
        return receipt({
          terminal: {
            ...active,
            incarnationId:
              changeIncarnation || drift === "incarnation" ? "replaced" : active.incarnationId,
            worktreePath: wrongTerminalShowLocation ? workspace : host.path,
            tabId: "tab",
            leafId: drift === "pane" ? "new-leaf" : "leaf",
            connected: live || startup,
            writable: live || startup,
            orphaned: false,
            agentIdentity: fallbackAgent || startup ? undefined : "codex",
            agentWait: waitingForUser || drift === "wait" ? { reason: "user-input" } : null,
            lastOutputAt:
              startupOutputChanged || drift === "output"
                ? startupLastOutputAt + 1
                : startupLastOutputAt,
          },
        });
      }
      case "terminal close": {
        const closingHandle = startup ? startupHandle : handle;
        expect(command).toEqual(["terminal", "close", "--terminal", closingHandle]);
        if (failClose) throw new Error("Unable to confirm the native close.");
        if (!keepTerminalAfterClose) startup = live = false;
        return receipt({ close: { handle: closingHandle, tabId: "tab", ptyKilled } });
      }
      case "agent list":
        expect(command).toEqual(["agent", "list", "--worktree", selector]);
        if (startup || !live) return receipt({ truncated: false, agents: [] });
        return receipt({
          truncated: false,
          agents: [
            {
              orcaSessionId: null,
              worktreeId,
              kind: "terminal",
              agent: "codex",
              state: agentState,
              paneKey: wrongPane ? "a-different-tab:leaf" : "tab:leaf",
            },
          ],
        });
      case "terminal read":
        if (startup) {
          expect(command).toEqual([
            "terminal",
            "read",
            "--terminal",
            startupHandle,
            "--limit",
            "20",
          ]);
          return receipt({
            terminal: {
              handle: startupHandle,
              status: "running",
              source: "stream",
              limited: false,
              truncated: false,
              tail: startupHasOutput ? ["trial % shell input", "trial %"] : ["trial %"],
            },
          });
        }
        expect(command).toEqual([
          "terminal",
          "read",
          "--terminal",
          handle,
          "--screen",
          "--limit",
          "250",
        ]);
        return receipt({
          terminal: {
            handle,
            status: "running",
            source: "screen",
            limited: false,
            truncated: false,
            ...frame,
          },
        });
      case "terminal send": {
        expect(command.slice(2, 4)).toEqual(["--terminal", handle]);
        if (command[4] === "--text") {
          expect(command.slice(4)).toEqual(["--text", "/mcp verbose"]);
          frame = pasted;
        } else {
          expect(command.slice(4)).toEqual(["--enter"]);
          frame = result;
        }
        return receipt({ send: { handle, accepted: true, bytesWritten: 1 } });
      }
      default:
        throw new Error("Unmodeled CLI command");
    }
  });
  const dependencies: TrialTerminalDependencies = {
    run,
    wait: async () => {},
    orca: "mock-orca",
    codex,
    codexHome: account,
    home: root,
  };
  const commands = (first: string, second: string) =>
    calls.filter(([group, command]) => group === first && command === second);
  return { dependencies, run, calls, commands };
}

describe("prepareTrialTerminal", () => {
  it.each(["one", "extra", "wrong-tool", "resources", "duplicate"])(
    "verifies the selected worker's exact effective scope inventory: %s",
    async (kind) => {
      const scope = { directory: root, dispatchKey: "dsp_" + "b".repeat(32) };
      const { name } = scopePaths(scope);
      const entry = [
        `  • ${name}: connected (1 tool)`,
        "    • Auth: Unsupported",
        "    • Tools: ask_trial_scope",
        "    • Resources: (none)",
        "    • Resource templates: (none)",
      ];
      if (kind === "extra") entry[0] = `  • ${name}: connected (2 tools)`;
      if (kind === "wrong-tool") entry[2] = "    • Tools: write_file";
      if (kind === "resources") entry[3] = "    • Resources: foreign";
      const tail = [
        ...inventory.filter((v) => !v.includes("No MCP tools") && v !== blankComposer),
        ...entry,
        ...(kind === "duplicate" ? entry : []),
        blankComposer,
      ];
      const { dependencies, commands } = fakeOrca({ result: { tail } }),
        onVerifiedProfile = vi.fn();
      const start = prepareTrialTerminal(workspace, {
        host,
        dependencies,
        scope,
        onVerifiedProfile,
      });
      if (kind !== "one") {
        await expect(start).rejects.toMatchObject({ stage: "mcp-inventory" });
        expect(onVerifiedProfile).not.toHaveBeenCalled();
        return;
      }
      expect(await start).toBe(handle);
      expect(onVerifiedProfile).toHaveBeenCalledOnce();
      const command = commands("terminal", "create")[0]?.at(-1);
      expect(command).toContain('enabled_tools=["ask_trial_scope"]');
      expect(command).toContain("/usr/bin/env");
      expect(command).toContain("--permission");
      expect(command).not.toContain("--allow-fs-write");
    },
  );

  it("hosts the terminal in the reserved worktree and starts Codex in the separate fixture", async () => {
    const codex = join(root, "stub ' codex");
    await writeFile(codex, "#!/bin/sh\npwd -P\nprintf '%s\\n' \"$@\"\n", { mode: 0o700 });
    const { dependencies, calls, commands } = fakeOrca({ codex, fallbackAgent: true });
    const onCreated = vi.fn(() => {
      expect(commands("terminal", "show")).toHaveLength(0);
      expect(commands("terminal", "send")).toHaveLength(0);
    });

    await expect(prepareTrialTerminal(workspace, { host, dependencies, onCreated })).resolves.toBe(
      handle,
    );

    expect(onCreated).toHaveBeenCalledExactlyOnceWith(handle, incarnationId);
    expect(calls[0]).toEqual(["worktree", "ps"]);
    expect(calls.every(([group]) => group !== "repo")).toBe(true);
    expect(commands("agent", "list")).toHaveLength(4);
    const [create] = commands("terminal", "create");
    const command = create?.at(-1) ?? "";
    expect(command).toMatch(/^cd .* && exec \/usr\/bin\/env -i/u);
    expect(command).toContain(`'CODEX_HOME=${account.replaceAll("'", "'\\''")}'`);
    const { stdout } = await promisify(execFile)("/bin/sh", ["-c", command], { cwd: host.path });
    expect(stdout.trimEnd().split("\n")).toEqual([
      workspace,
      "--cd",
      workspace,
      ...buildNotionOrcaWorkerCodexArgs(inventoryNames),
    ]);
    expect(commands("terminal", "send").map((command) => command.slice(4))).toEqual([
      ["--text", "/mcp verbose"],
      ["--enter"],
    ]);
    expect(calls.at(-1)?.slice(0, 2)).toEqual(["terminal", "list"]);
  });

  it("expands a truncated workspace count before using the exact listed worktree", async () => {
    const { dependencies, commands } = fakeOrca({ truncatedWorktrees: true });
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).resolves.toBe(handle);
    expect(commands("worktree", "ps")).toEqual([
      ["worktree", "ps"],
      ["worktree", "ps", "--limit", "2"],
    ]);
    expect(commands("repo", "add")).toHaveLength(0);
  });

  it.each(["extra file", "symbolic link", "hard link", "path alias"] as const)(
    "rejects a fixture with a %s before commands",
    async (variant) => {
      const { dependencies, run } = fakeOrca();
      let path = workspace;
      if (variant === "extra file") await writeFile(join(workspace, "additional.txt"), "sample");
      if (variant === "path alias") {
        path = join(root, "alias");
        await symlink(workspace, path);
      }
      if (variant === "symbolic link" || variant === "hard link") {
        const target = join(root, "other.txt");
        await writeFile(target, "sample");
        const name = join(workspace, "help.txt");
        await rm(name);
        await (variant === "symbolic link" ? symlink : link)(target, name);
      }
      await expect(prepareTrialTerminal(path, { host, dependencies })).rejects.toMatchObject({
        stage: "fixture",
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each(['sandbox_mode = "workspace-write"', '"sand\\u0062ox_mode" = "workspace-write"'])(
    "refuses legacy or ambiguous sandbox mode before operations",
    async (config) => {
      const { dependencies, run } = fakeOrca();
      await writeFile(join(account, "config.toml"), config);
      await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
        stage: "codex-preflight",
        message: expect.stringContaining("sandbox configuration"),
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("rejects a fixture inside a Git worktree", async () => {
    const { dependencies, run } = fakeOrca();
    await writeFile(join(root, ".git"), "gitdir: fixture-only\n");
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
      stage: "codex-preflight",
      message: "The trial fixture must be outside Git worktrees.",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { registered: false },
    { duplicateAddress: true },
    { mismatchedAddress: true },
    { mainWorktree: true },
    { archivedWorktree: true },
    { unrelatedParent: true },
    { environment: "remote" },
    { existingTerminal: true },
  ])("refuses an unavailable worktree or a host with an existing terminal", async (options) => {
    const { dependencies, commands } = fakeOrca(options);
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toThrow();
    expect(commands("repo", "add")).toHaveLength(0);
    expect(commands("terminal", "create")).toHaveLength(0);
    expect(commands("terminal", "send")).toHaveLength(0);
  });

  it("refuses the fixture itself as the Orca terminal host", async () => {
    const { dependencies, run } = fakeOrca();
    await expect(
      prepareTrialTerminal(workspace, { host: { ...host, path: workspace }, dependencies }),
    ).rejects.toMatchObject({ stage: "workspace" });
    expect(run).not.toHaveBeenCalled();
  });

  it("replaces only the untouched startup shell recorded at child creation", async () => {
    const { dependencies, calls, commands } = fakeOrca({ startup: true });
    const reservedHost = {
      ...host,
      startupTerminalHandle: startupHandle,
      startupTerminalIncarnationId: startupIncarnationId,
      startupTerminalLastOutputAt: startupLastOutputAt,
    };
    const phases: string[] = [];
    await expect(
      prepareTrialTerminal(workspace, {
        host: reservedHost,
        dependencies,
        recordStartupClose: async (phase) => {
          expect(commands("terminal", "close")).toHaveLength(phase === "requested" ? 0 : 1);
          phases.push(phase);
        },
        beforeCreate: async () => {
          expect(commands("terminal", "create")).toHaveLength(0);
          phases.push("create-reserved");
        },
        onCreated: () => {
          phases.push("created");
        },
      }),
    ).resolves.toBe(handle);
    expect(phases).toEqual(["requested", "verified", "create-reserved", "created"]);
    expect(commands("terminal", "close")).toEqual([
      ["terminal", "close", "--terminal", startupHandle],
    ]);
    expect(commands("terminal", "create")).toHaveLength(1);
    expect(
      calls.findIndex(([group, command]) => group === "terminal" && command === "close"),
    ).toBeLessThan(
      calls.findIndex(([group, command]) => group === "terminal" && command === "create"),
    );
  });

  it.each([{ failClose: true }, { ptyKilled: false }, { keepTerminalAfterClose: true }])(
    "keeps an unconfirmed startup closure before the product creation boundary",
    async (variant) => {
      const { dependencies, commands } = fakeOrca({ startup: true, ...variant });
      const beforeCreate = vi.fn(),
        recordStartupClose = vi.fn();
      const reserved = {
        ...host,
        startupTerminalHandle: startupHandle,
        startupTerminalIncarnationId: startupIncarnationId,
        startupTerminalLastOutputAt: startupLastOutputAt,
      };
      await expect(
        prepareTrialTerminal(workspace, {
          host: reserved,
          dependencies,
          beforeCreate,
          recordStartupClose,
        }),
      ).rejects.toMatchObject({ stage: "startup-terminal-close" });
      expect(recordStartupClose).toHaveBeenCalledExactlyOnceWith("requested");
      expect(beforeCreate).not.toHaveBeenCalled();
      expect(commands("terminal", "create")).toHaveLength(0);
    },
  );

  it("keeps an original live starter untouched when recovering its reported closure", async () => {
    const { dependencies, commands } = fakeOrca({ startup: true });
    await expect(
      prepareTrialTerminal(workspace, {
        host: {
          ...host,
          startupTerminalHandle: startupHandle,
          startupTerminalIncarnationId: startupIncarnationId,
          startupTerminalLastOutputAt: startupLastOutputAt,
        },
        dependencies,
        requireEmptyHost: true,
      }),
    ).rejects.toMatchObject({ stage: "startup-terminal-check" });
    expect(commands("terminal", "close")).toHaveLength(0);
    expect(commands("terminal", "create")).toHaveLength(0);
  });

  it("does not send the create request if the durable reservation fails", async () => {
    const { dependencies, commands } = fakeOrca();
    const beforeCreate = vi.fn(async () => {
      throw Error("fixture private error");
    });
    await expect(
      prepareTrialTerminal(workspace, { host, dependencies, beforeCreate }),
    ).rejects.toMatchObject({
      stage: "terminal-create-reservation",
      message: "Trial preparation failed.",
    });
    expect(commands("terminal", "create")).toHaveLength(0);
  });

  it.each(["partial agents", "agent count differs", "remaining visual layout"])(
    "blocks a create with %s in the original child inventory",
    async (variant) => {
      const { dependencies, commands } = fakeOrca();
      const run = dependencies.run;
      dependencies.run = async (file, args, opts) => {
        if (args[0] === "agent" && variant !== "remaining visual layout")
          return receipt({ agents: [], truncated: variant === "partial agents", totalCount: 1 });
        if (args.includes("--include-visual-layouts") && variant === "remaining visual layout")
          return receipt({ terminals: [], totalCount: 0, truncated: false, visualLayouts: [{}] });
        return run(file, args, opts);
      };
      await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
        stage: "terminal-inventory",
      });
      expect(commands("terminal", "create")).toHaveLength(0);
      expect(commands("terminal", "close")).toHaveLength(0);
    },
  );

  it.each([
    ["no receipt", {}],
    ["a replaced incarnation", { changeIncarnation: true }],
    ["changed output", { startupHasOutput: true }],
    ["a changed timestamp", { startupOutputChanged: true }],
    ["a second terminal", { existingTerminal: true }],
  ] as const)("leaves the startup shell untouched with %s", async (reason, variant) => {
    const { dependencies, commands } = fakeOrca({ startup: true, ...variant });
    const reservedHost =
      reason === "no receipt"
        ? host
        : {
            ...host,
            startupTerminalHandle: startupHandle,
            startupTerminalIncarnationId: startupIncarnationId,
            startupTerminalLastOutputAt: startupLastOutputAt,
          };
    await expect(
      prepareTrialTerminal(workspace, { host: reservedHost, dependencies }),
    ).rejects.toMatchObject({ stage: "startup-terminal-check" });
    expect(commands("terminal", "close")).toHaveLength(0);
    expect(commands("terminal", "create")).toHaveLength(0);
    expect(commands("terminal", "send")).toHaveLength(0);
  });

  it("keeps an ambiguous create failure redacted and never retries it", async () => {
    const { dependencies, commands } = fakeOrca({ failCreate: true });
    const onCreated = vi.fn();
    await expect(
      prepareTrialTerminal(workspace, { host, dependencies, onCreated }),
    ).rejects.toMatchObject({
      stage: "terminal-create",
      message: "Orca terminal create did not return success. Inspect the original operation.",
    });
    expect(onCreated).not.toHaveBeenCalled();
    expect(commands("terminal", "create")).toHaveLength(1);
    expect(commands("terminal", "send")).toHaveLength(0);
  });

  it.each([
    { initial: { tail: ["Use Enter to trust the folder", blankComposer] } },
    { initial: { tail: opening, source: "screen-unavailable" } },
    { initial: { tail: opening, draft: "pending human input" } },
    { changeIncarnation: true },
    { createdInWrongWorkspace: true },
    { wrongTerminalListLocation: true },
    { wrongTerminalShowLocation: true },
    { fallbackAgent: true, wrongPane: true },
    { duplicateAfterCreate: true },
  ])("never types into an unverified composer or replaced terminal", async (options) => {
    const { dependencies, commands } = fakeOrca(options);
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toThrow();
    expect(commands("terminal", "send")).toHaveLength(0);
  });

  it("does not press Enter when the screen shows an unexpected draft", async () => {
    const { dependencies, commands } = fakeOrca({
      pasted: { tail: ["› unrelated"], draft: "unrelated" },
    });
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
      stage: "mcp-command-draft",
    });
    expect(commands("terminal", "send").map((command) => command.slice(4))).toEqual([
      ["--text", "/mcp verbose"],
    ]);
  });

  it("requires exact metadata when Codex renders only the slash argument", async () => {
    const { dependencies, commands } = fakeOrca({
      pasted: { tail: ["› verbose", "›"], draft: "/help verbose" },
    });
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
      stage: "mcp-command-draft",
    });
    expect(commands("terminal", "send").map((command) => command[4])).toEqual(["--text"]);
  });

  it.each([
    { tail: inventory.filter((line) => !line.includes("codex_tui")) },
    {
      tail: inventory.map((line) =>
        line.replace("codex_tui: disabled (0 tools)", "codex_tui: connected (12 tools)"),
      ),
    },
    {
      tail: inventory.map((line) => line.replace("    • Tools: (none)", "    • Tools: extra_tool")),
    },
    { tail: [...inventory.slice(0, -1), "  • unexpected: disabled (0 tools)", blankComposer] },
    { tail: inventory, truncated: true },
    { tail: inventory, limited: true },
    { tail: inventory.slice(1) },
  ])("refuses an incomplete or active effective inventory", async (result) => {
    const { dependencies, commands } = fakeOrca({ result });
    await expect(prepareTrialTerminal(workspace, { host, dependencies })).rejects.toMatchObject({
      stage: "mcp-inventory",
    });
    expect(commands("terminal", "create")).toHaveLength(1);
    expect(commands("terminal", "send")).toHaveLength(2);
    expect(commands("terminal", "close")).toHaveLength(0);
  });

  it.each([
    { startWith: "opening" as const, sends: ["--text", "--enter"] },
    { startWith: "pasted" as const, sends: ["--enter"] },
    { startWith: "verified" as const, sends: [] },
  ])(
    "resumes only the journaled terminal from its current screen",
    async ({ startWith, sends }) => {
      const { dependencies, commands } = fakeOrca({ live: true, startWith });
      const onCreated = vi.fn();
      await expect(
        prepareTrialTerminal(workspace, {
          host,
          dependencies,
          onCreated,
          resumeHandle: handle,
          resumeIncarnationId: incarnationId,
        }),
      ).resolves.toBe(handle);
      expect(onCreated).not.toHaveBeenCalled();
      expect(commands("repo", "add")).toHaveLength(0);
      expect(commands("terminal", "create")).toHaveLength(0);
      expect(commands("terminal", "send").map((command) => command[4])).toEqual(sends);
    },
  );

  it("rejects resuming an unlisted terminal without registering or creating", async () => {
    const { dependencies, commands } = fakeOrca({ live: true });
    await expect(
      prepareTrialTerminal(workspace, {
        host,
        dependencies,
        resumeHandle: otherHandle,
        resumeIncarnationId: incarnationId,
      }),
    ).rejects.toMatchObject({ stage: "terminal-resume" });
    expect(commands("terminal", "create")).toHaveLength(0);
    expect(commands("terminal", "send")).toHaveLength(0);
  });

  it.each(["opening", "pasted", "verified"] as const)(
    "checks a previously prepared %s screen for dispatch without typing",
    async (startWith) => {
      const { dependencies, commands } = fakeOrca({ live: true, startWith });
      const inspect = prepareTrialTerminal(workspace, {
        host,
        dependencies,
        requireVerifiedInventory: true,
        resumeHandle: handle,
        resumeIncarnationId: incarnationId,
      });
      if (startWith === "verified") await expect(inspect).resolves.toBe(handle);
      else await expect(inspect).rejects.toMatchObject({ stage: "terminal-readiness" });
      expect(commands("terminal", "create")).toHaveLength(0);
      expect(commands("terminal", "send")).toHaveLength(0);
    },
  );

  it.each([
    { wrongTerminalListLocation: true },
    { wrongTerminalShowLocation: true },
    { changeIncarnation: true },
  ])(
    "rejects resuming a terminal whose location or incarnation differs from the receipt",
    async (variant) => {
      const { dependencies, commands } = fakeOrca({ live: true, ...variant });
      await expect(
        prepareTrialTerminal(workspace, {
          host,
          dependencies,
          resumeHandle: handle,
          resumeIncarnationId: incarnationId,
        }),
      ).rejects.toMatchObject({ stage: "terminal-resume" });
      expect(commands("terminal", "create")).toHaveLength(0);
      expect(commands("terminal", "send")).toHaveLength(0);
    },
  );

  it("refuses to resume an older terminal receipt that lacks an incarnation", async () => {
    const { dependencies, run } = fakeOrca({ live: true });
    await expect(
      prepareTrialTerminal(workspace, { host, dependencies, resumeHandle: handle }),
    ).rejects.toMatchObject({ stage: "terminal-resume" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("closeTrialTerminal", () => {
  it.each(["idle", "done"])(
    "closes the exact %s terminal once and verifies the worktree stays empty",
    async (agentState) => {
      const { dependencies, commands } = fakeOrca({ live: true, agentState });
      await expect(
        closeTrialTerminal(host, handle, incarnationId, dependencies),
      ).resolves.toBeUndefined();
      await expect(
        closeTrialTerminal(host, handle, incarnationId, dependencies),
      ).resolves.toBeUndefined();
      expect(commands("terminal", "close")).toEqual([["terminal", "close", "--terminal", handle]]);
      expect(commands("terminal", "list")).toHaveLength(3);
      expect(commands("terminal", "show")).toHaveLength(2);
    },
  );

  it.each([
    { live: true, existingTerminal: true },
    { live: true, wrongTerminalListLocation: true },
    { live: true, wrongTerminalShowLocation: true },
    { live: true, registered: false },
  ])("leaves extra or mismatched terminals untouched", async (variant) => {
    const { dependencies, commands } = fakeOrca(variant);
    await expect(
      closeTrialTerminal(host, handle, incarnationId, dependencies),
    ).rejects.toMatchObject({
      stage: "terminal-close",
    });
    expect(commands("terminal", "close")).toHaveLength(0);
  });

  it.each([
    { changeIncarnation: true },
    { wrongPane: true },
    { agentState: "working" },
    { agentState: "blocked" },
    { agentState: "unknown" },
    { waitingForUser: true },
    { initial: { tail: opening, draft: "pending user input" } },
    { initial: { tail: [...opening.slice(0, -1), "› pending input"] } },
    { initial: { tail: opening, truncated: true } },
  ])("leaves an active or unverified terminal untouched", async (variant) => {
    const { dependencies, commands } = fakeOrca({ live: true, ...variant });
    await expect(
      closeTrialTerminal(host, handle, incarnationId, dependencies),
    ).rejects.toMatchObject({
      stage: "terminal-close",
    });
    expect(commands("terminal", "close")).toHaveLength(0);
  });

  it.each(["incarnation", "pane", "output", "wait"] as const)(
    "leaves the recorded terminal untouched if its %s changes between the two observations",
    async (closingDrift) => {
      const { dependencies, commands } = fakeOrca({ live: true, closingDrift });
      await expect(
        closeTrialTerminal(host, handle, incarnationId, dependencies),
      ).rejects.toMatchObject({
        stage: "terminal-close",
        message: "The recorded terminal changed before closure.",
      });
      expect(commands("terminal", "show")).toHaveLength(2);
      expect(commands("terminal", "close")).toHaveLength(0);
    },
  );

  it.each([{ failClose: true }, { keepTerminalAfterClose: true }])(
    "preserves an uncertain closure as a failure and never retries it",
    async (variant) => {
      const { dependencies, commands } = fakeOrca({ live: true, ...variant });
      await expect(
        closeTrialTerminal(host, handle, incarnationId, dependencies),
      ).rejects.toMatchObject({
        stage: "terminal-close",
      });
      expect(commands("terminal", "close")).toHaveLength(1);
    },
  );
});
