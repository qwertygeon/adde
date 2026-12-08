import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireTrialWorktree,
  readTrialRecoveryHost,
  readTrialStartupShell,
  readTrialWorktree,
  releaseTrialWorktree,
  requireIdleTrialStartupTerminal,
  type TrialWorktreeDependencies,
} from "../../src/pilot/notion-orca/trial-worktree.js";

const key = "dsp_worktree1";
const oldKey = "dsp_previous";
const base = "a".repeat(40);
const later = "c".repeat(40);
const repoId = "repo-adde";
const nonce = "05859e10ed1c49adbf77bdff";
const parentRef = "refs/heads/feature/notion-orca-read";
const headRow = (path: string, branch: string, head = base) =>
  `worktree ${path}\0HEAD ${head}\0branch ${branch}\0\0`;
const ok = (result: unknown) => JSON.stringify({ ok: true, result });
const resource = fileURLToPath(new URL("../..", import.meta.url));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(resource), ".notion-trial-worktree-"));
});
afterEach(() => rmSync(root, { recursive: true }));

function fixture() {
  const main = join(root, "main");
  const parent = join(root, "pilot");
  const dir = join(root, "state");
  const common = join(main, ".git");
  const suffix = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const path = join(root, `adde-trial-${suffix}-${nonce}`);
  const parentId = `${repoId}::${parent}`;
  const id = `${repoId}::${path}`;
  const selector = "identity:trial-instance";
  mkdirSync(main);
  mkdirSync(parent);
  mkdirSync(common);
  mkdirSync(dir, { mode: 0o700 });
  const parentRow = {
    id: parentId,
    repoId,
    path: parent,
    branch: parentRef,
    hostId: "local",
    isMainWorktree: false,
    identity: { key: "developer-instance" },
    address: { environment: "local", worktree: "identity:developer-instance" },
  };
  let name = "";
  let comment = "";
  const creates: string[][] = [];
  const removals: string[][] = [];
  const branchDeletes: string[][] = [];
  const reference = () => join(common, "refs", "heads", name);
  const reflog = () => join(common, "logs", "refs", "heads", name);
  const state = {
    exists: false,
    branchExists: false,
    branchExistsAfterRm: false,
    baseReachable: true,
    branchConfig: "",
    branchDeleteRefused: false,
    childBranch: undefined as string | undefined,
    childHead: base,
    parentHead: base,
    parentPath: parent,
    dirty: "",
    index: "H example.txt\0",
    identity: "trial-instance",
    lineage: parentId,
    cliProvenance: "created-by-cli",
    removing: false,
    removalRecorded: false,
    remainingChildren: [] as string[],
    terminalHandles: [] as string[],
    shellTail: ["pilot% "],
    shellDraft: undefined as string | undefined,
    shellIncarnation: "shell-incarnation",
    shellLastOutputAt: 1700,
    childCreatedAt: 1650,
    cliCreatedAt: 1600,
    onWait: undefined as (() => void) | undefined,
    agents: [] as { kind: string; state: string }[],
    tabs: [] as unknown[],
    lsofHasConsumer: false,
    hideRuntimeCapabilities: false,
    hideRemovalStatus: false,
    rmRefused: false,
    rmResponseLost: false,
    createResponseLost: false,
    beforeCreate: undefined as undefined | (() => Promise<void>),
    beforeRemove: undefined as undefined | (() => Promise<void>),
  };
  const deps: TrialWorktreeDependencies = {
    orca: "orca-fixture",
    now: () => (creates.length ? 1900 : 1500),
    nonce: () => nonce,
    wait: async () => state.onWait?.(),
    async run(executable, args, cwd) {
      if (executable === "/usr/bin/git") {
        expect(args.slice(0, 2)).toEqual(["-C", cwd]);
        const op = args.slice(2);
        if (op[0] === "rev-parse") return cwd + "\n" + common + "\n";
        if (op[0] === "worktree") {
          expect(op).toEqual(["worktree", "list", "--porcelain", "-z"]);
          return (
            headRow(main, "refs/heads/main") +
            headRow(parent, parentRef, state.parentHead) +
            (state.exists
              ? headRow(path, state.childBranch ?? `refs/heads/${name}`, state.childHead)
              : "")
          );
        }
        if (op[0] === "for-each-ref") return state.branchExists ? `refs/heads/${name}\n` : "";
        if (op[0] === "merge-base") {
          expect(op).toEqual(["merge-base", "--is-ancestor", base, state.parentHead]);
          if (!state.baseReachable) throw Error("Base is no longer merged into the parent");
          return "";
        }
        if (op[0] === "config") {
          expect(op).toEqual([
            "config",
            "--null",
            "--show-origin",
            "--show-scope",
            "--get-regexp",
            `^branch\\.${name}\\.`,
          ]);
          return state.branchConfig;
        }
        if (op[0] === "branch") {
          expect(op).toEqual(["branch", "-d", "--", name]);
          expect(cwd).toBe(parent);
          expect(state.exists).toBe(false);
          branchDeletes.push(op);
          if (state.branchDeleteRefused) throw Error("Git refused the branch deletion");
          rmSync(reference());
          rmSync(reflog());
          state.branchExists = false;
          return "";
        }
        if (op[0] === "ls-files") return state.index;
        if (op.includes("status")) {
          expect(op).toContain("--ignored");
          expect(op).toContain("--untracked-files=all");
          return state.dirty;
        }
      }
      if (executable === "/usr/sbin/lsof") {
        expect(args).toEqual(["-nP", "-F", "p", "+D", path]);
        if (state.lsofHasConsumer) return "p123\n";
        throw Object.assign(new Error("No open files"), { code: 1, stdout: "", stderr: "" });
      }
      expect(executable).toBe(deps.orca);
      expect(args.slice(-3)).toEqual(["--environment", "local", "--json"]);
      const options = args.slice(2, -3);
      const choose = (flag: string) => options[options.indexOf(flag) + 1] ?? "";
      const child = () => ({
        id,
        repoId,
        path,
        hostId: "local",
        isMainWorktree: false,
        branch: `refs/heads/${name}`,
        identity: { key: state.identity },
        address: { environment: "local", worktree: `identity:${state.identity}` },
        parentWorktreeId: state.lineage,
        parent: {
          state: "known",
          address: { environment: "local", worktree: "id:" + state.lineage },
        },
        childWorktreeIds: state.remainingChildren,
        displayName: name,
        comment,
        baseRef: base,
        cliProvenance: { kind: state.cliProvenance, createdAt: state.cliCreatedAt },
        createdAt: state.childCreatedAt,
        removing: state.removing,
        removalRecorded: state.removalRecorded,
      });
      switch (args.slice(0, 2).join(" ")) {
        case "worktree current":
          return ok({ worktree: { ...parentRow, path: state.parentPath } });
        case "worktree create": {
          name = choose("--name");
          comment = choose("--comment");
          const intentPath = join(dir, "orca-worktree-intent.json");
          expect(statSync(intentPath).mode & 0o777).toBe(0o600);
          expect(JSON.parse(readFileSync(intentPath, "utf8"))).toMatchObject({
            key,
            name,
            base,
            parent: { id: parentId, path: parent },
          });
          expect(options).toEqual([
            "--repo",
            "id:" + repoId,
            "--name",
            name,
            "--branch",
            name,
            "--base-branch",
            base,
            "--parent-worktree",
            parentRow.address.worktree,
            "--comment",
            "ADDE trial " + name,
            "--setup",
            "skip",
          ]);
          creates.push(options);
          await state.beforeCreate?.();
          mkdirSync(path);
          mkdirSync(dirname(reference()), { recursive: true });
          mkdirSync(dirname(reflog()), { recursive: true });
          writeFileSync(reference(), `${base}\n`);
          writeFileSync(
            reflog(),
            `${"0".repeat(40)} ${base} Trial <fixture@local> 1796140158 +0900\tbranch: Created from ${base}\n`,
          );
          state.branchConfig = `local\0file:${join(common, "config")}\0branch.${name}.base\n${base}\0`;
          state.exists = true;
          state.branchExists = true;
          if (state.createResponseLost) throw Error("Creation acknowledgement lost");
          return ok({ worktree: child() });
        }
        case "worktree show":
          expect(options).toEqual(["--worktree", "id:" + id]);
          return ok({ worktree: child() });
        case "worktree ps": {
          const worktrees = [{ worktreeId: parentId, path: parent, hostId: "local" }];
          if (state.exists) worktrees.push({ worktreeId: id, path, hostId: "local" });
          return ok({ worktrees, totalCount: worktrees.length, truncated: false });
        }
        case "terminal list":
          return ok({
            totalCount: state.terminalHandles.length,
            truncated: false,
            terminals: state.terminalHandles.map((handle) => ({
              handle,
              incarnationId: state.shellIncarnation,
            })),
          });
        case "terminal show":
          return ok({
            terminal: {
              handle: choose("--terminal"),
              incarnationId: state.shellIncarnation,
              worktreeId: id,
              worktreePath: path,
              executionHostId: "local",
              connected: true,
              writable: true,
              lastOutputAt: state.shellLastOutputAt,
            },
          });
        case "terminal read":
          return ok({
            terminal: {
              handle: choose("--terminal"),
              status: "running",
              source: "stream",
              truncated: false,
              limited: false,
              tail: state.shellTail,
              draft: state.shellDraft,
            },
          });
        case "agent list":
          return ok({ agents: state.agents, truncated: false });
        case "tab list":
          return ok({ tabs: state.tabs });
        case "status --environment":
          return ok({
            runtime: {
              reachable: true,
              capabilities: state.hideRuntimeCapabilities
                ? []
                : [
                    "worktree.remove-branch-policy.v1",
                    ...(state.hideRemovalStatus ? [] : ["worktree.background-removal.v1"]),
                  ],
            },
          });
        case "worktree rm":
          expect(options.slice(0, 2)).toEqual(["--worktree", selector]);
          expect(options.slice(2)).toEqual(
            options.includes("--delete-branch") ? ["--delete-branch"] : [],
          );
          expect(statSync(join(dir, "orca-worktree-removal.json")).mode & 0o777).toBe(0o600);
          expect(statSync(join(dir, "orca-worktree-release.sqlite")).mode & 0o777).toBe(0o600);
          removals.push(options);
          await state.beforeRemove?.();
          if (state.rmRefused) throw Error("Temporary removal refusal");
          rmdirSync(path);
          state.exists = false;
          state.branchExists = !options.includes("--delete-branch") || state.branchExistsAfterRm;
          if (!state.branchExists) {
            rmSync(reference());
            rmSync(reflog());
          }
          if (state.rmResponseLost) throw Error("Removal acknowledgement lost");
          return ok({ removed: true });
        default:
          throw Error("Unexpected command in fixture " + executable + " " + args.join(" "));
      }
    },
  };
  return {
    deps,
    state,
    dir,
    main,
    parent,
    id,
    path,
    selector,
    creates,
    removals,
    branchDeletes,
    reference,
    reflog,
    acquire: (attempt = key) => acquireTrialWorktree(dir, parent, attempt, deps),
    read: (attempt = key) => readTrialWorktree(dir, attempt, deps),
    release: (attempt = key) =>
      releaseTrialWorktree(dir, { attemptKey: attempt, dependencies: deps }),
  };
}

describe("trial worktree", () => {
  it("resolves only the original recovery child without acquiring or clearing a checkout", async () => {
    const f = fixture();
    const recover = (attempt = key, parent = f.parent) =>
      readTrialRecoveryHost(f.dir, attempt, parent, f.deps);
    await expect(recover()).rejects.toThrow();
    expect(f.creates).toHaveLength(0);
    const host = await f.acquire();
    expect(await recover()).toEqual({ host, createdAt: f.state.childCreatedAt });
    await expect(recover("dsp_" + "1".repeat(32))).rejects.toThrow();
    await expect(recover(key, f.main)).rejects.toThrow();
    f.state.remainingChildren = ["another"];
    await expect(recover()).rejects.toThrow();
    f.state.remainingChildren = [];
    writeFileSync(join(f.dir, "orca-worktree-removal.json"), "true", { mode: 0o600 });
    await expect(recover()).rejects.toThrow();
    expect(f.creates).toHaveLength(1);
    expect(f.removals).toHaveLength(0);
  });

  it("records intent and identity before use, removes only the exact child and confirms absence", async () => {
    const f = fixture();
    expect(await f.release()).toBe("absent");
    expect(await f.read()).toBeUndefined();
    const target = { path: f.path, id: f.id, selector: f.selector };
    expect(await f.acquire()).toEqual(target);
    expect(await f.read()).toEqual(target);
    expect(statSync(join(f.dir, "orca-worktree-receipt.json")).mode & 0o777).toBe(0o600);
    f.state.parentHead = later;
    expect(await f.acquire()).toEqual(target);
    expect(f.creates).toHaveLength(1);
    expect(await f.release()).toBe("removed");
    expect(await f.release()).toBe("absent");
    expect(await f.read()).toBeUndefined();
    await expect(f.acquire()).rejects.toThrow("already requested");
    expect(f.removals).toHaveLength(1);
  });

  it("recovers the same worktree after a lost create response", async () => {
    const f = fixture();
    f.state.createResponseLost = true;
    f.state.terminalHandles = ["term_unverified"];
    await expect(f.acquire()).rejects.toThrow("acknowledgement lost");
    await expect(f.read()).rejects.toThrow("no verified trial child receipt");
    expect(await f.acquire()).toEqual({ path: f.path, id: f.id, selector: f.selector });
    expect(await f.release()).toBe("pending");
    expect(f.creates).toHaveLength(1);
    expect(f.removals).toHaveLength(0);
  });

  it("issues a single create from concurrent invocations", async () => {
    const f = fixture();
    let allow!: () => void;
    let signal!: () => void;
    const claimed = new Promise<void>((resolve) => {
      signal = resolve;
    });
    f.state.beforeCreate = () =>
      new Promise<void>((resolve) => {
        allow = resolve;
        signal();
      });
    const first = f.acquire();
    await claimed;
    try {
      await expect(f.acquire()).rejects.toThrow("creation is unresolved");
    } finally {
      allow();
    }
    await first;
    expect(f.creates).toHaveLength(1);
  });

  it("rejects a different attempt, main checkout, wrong local address and symlink state path", async () => {
    const f = fixture();
    await expect(acquireTrialWorktree(f.dir, f.main, key, f.deps)).rejects.toThrow();
    await expect(f.acquire("../outside")).rejects.toThrow("Invalid trial attempt key");
    f.state.parentPath = f.main;
    await expect(f.acquire()).rejects.toThrow();
    f.state.parentPath = f.parent;
    await f.acquire();
    await expect(f.acquire(oldKey)).rejects.toThrow("belongs to another attempt");
    await expect(f.read(oldKey)).rejects.toThrow("no verified trial child receipt");
    expect(await f.release(oldKey)).toBe("pending");
    const alias = join(root, "state-link");
    symlinkSync(f.dir, alias);
    await expect(acquireTrialWorktree(alias, f.parent, key, f.deps)).rejects.toThrow();
    expect(f.creates).toHaveLength(1);
    expect(f.removals).toHaveLength(0);
  });

  it.each([
    ["local commit", { childHead: later }],
    ["changed branch", { childBranch: "refs/heads/user" }],
    ["untracked files", { dirty: "?? notes\0" }],
    ["ignored files", { dirty: "!! personal\0" }],
    ["hidden index entries", { index: "h user.txt\0" }],
    ["replaced Orca identity", { identity: "someone-else" }],
    ["wrong CLI creation provenance", { cliProvenance: "unrecognized" }],
    ["lost parent lineage", { lineage: "other-parent" }],
    ["dependent child", { remainingChildren: ["dependent"] }],
    ["live terminal", { terminalHandles: ["term_worker"] }],
    ["running agent", { agents: [{ kind: "chat", state: "working" }] }],
    ["browser tab", { tabs: [{ id: "user-tab" }] }],
    ["outside process", { lsofHasConsumer: true }],
    ["legacy branch cleanup", { hideRuntimeCapabilities: true }],
  ])("preserves the worktree with %s", async (_label, changed) => {
    const f = fixture();
    await f.acquire();
    Object.assign(f.state, changed);
    expect(await f.release()).toBe("pending");
    expect(f.removals).toHaveLength(0);
  });

  it("confirms the original checkout gone without another removal after a lost success reply", async () => {
    const f = fixture();
    await f.acquire();
    f.state.rmResponseLost = true;
    expect(await f.release()).toBe("pending");
    expect(await f.release()).toBe("absent");
    expect(f.removals).toHaveLength(1);
  });

  it.each(["true\n", ""])(
    "recovers a removal intent left before Orca was called (%j)",
    async (marker) => {
      const f = fixture();
      await f.acquire();
      writeFileSync(join(f.dir, "orca-worktree-removal.json"), marker, { mode: 0o600 });
      await expect(f.acquire()).rejects.toThrow("already requested");
      expect(await f.release()).toBe("removed");
      expect(f.removals).toHaveLength(1);
    },
  );

  it("rechecks the original child after a definitive refusal", async () => {
    const f = fixture();
    await f.acquire();
    f.state.rmRefused = true;
    expect(await f.release()).toBe("pending");
    f.state.rmRefused = false;
    f.state.dirty = "?? new-user-file\0";
    expect(await f.release()).toBe("pending");
    expect(f.removals).toHaveLength(1);
    f.state.dirty = "";
    expect(await f.release()).toBe("removed");
    expect(f.removals).toHaveLength(2);
  });

  it.each([
    ["active removal", { removing: true }],
    ["recorded removal", { removalRecorded: true }],
    ["replacement checkout", { identity: "different-owner" }],
    ["unavailable removal status", { hideRemovalStatus: true }],
  ])("keeps a previous removal pending with %s", async (_label, state) => {
    const f = fixture();
    await f.acquire();
    writeFileSync(join(f.dir, "orca-worktree-removal.json"), "true\n", { mode: 0o600 });
    Object.assign(f.state, state);
    expect(await f.release()).toBe("pending");
    expect(f.removals).toHaveLength(0);
  });

  it("uses one removal request when callers compete for the same attempt", async () => {
    const f = fixture();
    await f.acquire();
    let complete!: () => void;
    let entered!: () => void;
    const dispatched = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.state.beforeRemove = () =>
      new Promise<void>((resolve) => {
        complete = resolve;
        entered();
      });
    const first = f.release();
    await dispatched;
    try {
      expect(await f.release()).toBe("pending");
      expect(f.removals).toHaveLength(1);
    } finally {
      complete();
    }
    expect(await first).toBe("removed");
    expect(await f.release()).toBe("absent");
    expect(f.removals).toHaveLength(1);
  });

  it("removes the unchanged owned branch Orca retained using the parent checkout", async () => {
    const f = fixture();
    await f.acquire();
    f.state.branchExistsAfterRm = true;
    expect(await f.release()).toBe("removed");
    expect(await f.release()).toBe("absent");
    expect(f.removals).toHaveLength(1);
    expect(f.branchDeletes).toEqual([["branch", "-d", "--", basename(f.path)]]);
  });

  it("recovers a retained branch after the original checkout-removal reply was lost", async () => {
    const f = fixture();
    await f.acquire();
    f.state.branchExistsAfterRm = true;
    f.state.rmResponseLost = true;
    expect(await f.release()).toBe("pending");
    expect(await f.read()).toBeUndefined();
    expect(await f.release()).toBe("removed");
    expect(f.removals).toHaveLength(1);
    expect(f.branchDeletes).toHaveLength(1);
  });

  it("preserves an occupied or unsupported branch whose pre-removal evidence is missing", async () => {
    const f = fixture();
    await f.acquire();
    f.state.branchConfig += `local\0file:/user/config\0branch.${basename(f.path)}.merge\nrefs/heads/main\0`;
    expect(await f.release()).toBe("pending");
    expect(f.removals[0]).toEqual(["--worktree", f.selector]);
    f.state.branchConfig = "";
    expect(await f.release()).toBe("pending");
    expect(f.branchDeletes).toHaveLength(0);
  });

  it.each(["recreated ref", "changed reflog", "new user config", "diverged parent"])(
    "preserves the retained branch after %s",
    async (change) => {
      const f = fixture();
      await f.acquire();
      f.state.branchExistsAfterRm = true;
      f.state.beforeRemove = async () => {
        if (change === "recreated ref") {
          const existing = readFileSync(f.reference());
          renameSync(f.reference(), f.reference() + ".original");
          writeFileSync(f.reference(), existing);
        } else if (change === "changed reflog") {
          writeFileSync(
            f.reflog(),
            readFileSync(f.reflog(), "utf8") + "record of another commit\n",
          );
        } else if (change === "new user config") {
          f.state.branchConfig += `local\0file:/user/config\0branch.${basename(f.path)}.remote\norigin\0`;
        } else {
          f.state.baseReachable = false;
        }
      };
      expect(await f.release()).toBe("pending");
      expect(f.branchDeletes).toHaveLength(0);
    },
  );

  it("reports pending after Git refuses a verified non-forced cleanup", async () => {
    const f = fixture();
    await f.acquire();
    f.state.branchExistsAfterRm = true;
    f.state.branchDeleteRefused = true;
    expect(await f.release()).toBe("pending");
    expect(f.branchDeletes).toEqual([["branch", "-d", "--", basename(f.path)]]);
    expect(f.state.branchExists).toBe(true);
  });

  it("never replaces malformed or non-private ownership records", async () => {
    const f = fixture();
    await f.acquire();
    chmodSync(join(f.dir, "orca-worktree-intent.json"), 0o644);
    await expect(f.acquire()).rejects.toThrow("record is invalid");
    expect(await f.release()).toBe("pending");
    expect(f.creates).toHaveLength(1);
    expect(f.removals).toHaveLength(0);
  });

  it("binds a freshly created untouched shell and rejects changed terminal evidence", async () => {
    const f = fixture();
    f.state.terminalHandles = ["term_startup"];
    const owned = await f.acquire();
    expect(owned).toMatchObject({
      startupTerminalHandle: "term_startup",
      startupTerminalIncarnationId: "shell-incarnation",
      startupTerminalLastOutputAt: 1700,
    });
    expect(await f.read()).toEqual(owned);
    await requireIdleTrialStartupTerminal(owned, f.deps);
    f.state.shellTail = ["pilot% echo hello", "hello", "pilot%"];
    await expect(requireIdleTrialStartupTerminal(owned, f.deps)).rejects.toThrow(
      "untouched shell prompt",
    );
  });

  function powerlevelPrompt(path: string): [string, string] {
    const name = basename(path);
    const abbreviatedBranch = `${name.slice(0, 12)}…${name.slice(-12)}`;
    return [
      `╭─    ~/o/w/adde/${name}    ${abbreviatedBranch} ──── ✔  00:49:19  ─╮`,
      "╰─                                                                                 ─╯",
    ];
  }

  it("waits for a sole startup terminal's pristine two-line prompt", async () => {
    const f = fixture();
    f.state.terminalHandles = ["term_startup"];
    f.state.shellTail = [];
    f.state.onWait = () => {
      f.state.shellTail = powerlevelPrompt(f.path);
    };
    const host = await f.acquire();
    expect(host.startupTerminalHandle).toBe("term_startup");
    await requireIdleTrialStartupTerminal(host, f.deps);
    f.state.shellDraft = "echo user draft";
    await expect(requireIdleTrialStartupTerminal(host, f.deps)).rejects.toThrow(
      "untouched shell prompt",
    );
    f.state.shellDraft = undefined;
    f.state.shellTail[1] = "╰─ echo user draft ─╯";
    await expect(requireIdleTrialStartupTerminal(host, f.deps)).rejects.toThrow(
      "untouched shell prompt",
    );
  });

  it("reconciles an earlier witnessed shell without altering the existing receipt", async () => {
    const f = fixture();
    f.state.terminalHandles = ["term_startup"];
    f.state.shellTail = [];
    expect((await f.acquire()).startupTerminalHandle).toBeUndefined();
    f.state.shellTail = powerlevelPrompt(f.path);
    const observed = {
      handle: "term_startup",
      incarnationId: "shell-incarnation",
      lastOutputAt: 1700,
    };
    const read = () => readTrialStartupShell(f.dir, key, observed, f.deps);
    expect((await read())?.startupTerminalHandle).toBe("term_startup");
    expect((await f.read())?.startupTerminalHandle).toBeUndefined();
    const [header, input] = powerlevelPrompt(f.path);
    f.state.shellTail = [header.replace(`/${basename(f.path)} `, "/other "), input];
    await expect(read()).rejects.toThrow("untouched shell prompt");
    f.state.shellTail = powerlevelPrompt(f.path);
    f.state.shellIncarnation = "replaced";
    await expect(read()).rejects.toThrow("startup terminal changed");
    f.state.shellIncarnation = "shell-incarnation";
    f.state.childCreatedAt = 1800;
    await expect(read()).rejects.toThrow("startup window");
    expect(f.creates).toHaveLength(1);
    expect(f.removals).toHaveLength(0);
  });
});
