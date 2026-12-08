import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { basename, isAbsolute, join } from "node:path";
import type { TestProject } from "vitest/node";
import {
  caseRecord,
  identity,
  ownerFile,
  registerRunOwner,
  reportPriorRuns,
} from "./prior-test-runs.js";
import { waitFor } from "./wait.js";
import { observeWorktree } from "./worktree-residue.js";

interface Directory {
  path: string;
  identity: string;
}

export interface Run {
  control: Directory;
  name: string;
  marker: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    addeOwnedRun: Run;
  }
}

function directory(path: string): Directory {
  const stat = fs.lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error(`시험 디렉터리를 확인할 수 없습니다: ${path}`);
  return { path, identity: identity(stat) };
}

function check(expected: Directory) {
  if (directory(expected.path).identity !== expected.identity)
    throw new Error(`시험 디렉터리가 교체되었습니다: ${expected.path}`);
}

type ActiveRun = Run & { root: string };

function readActiveRun(run: Run): ActiveRun {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(join(run.control.path, "location"), flags);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("실행 위치 기록의 형태를 확인할 수 없습니다.");
    const root = fs.readFileSync(fd, "utf8");
    if (!isAbsolute(root) || root !== join(tmpdir(), run.name))
      throw new Error("실행 위치가 등록한 디렉터리 이름과 다릅니다.");
    return { ...run, root };
  } finally {
    fs.closeSync(fd);
  }
}

function checkRoot(run: ActiveRun) {
  const physical = directory(run.root);
  directory(join(run.control.path, "ready-" + physical.identity));
  directory(join(run.root, run.marker));
  return physical;
}

function claimRoot(run: Run): ActiveRun | undefined {
  check(run.control);
  try {
    fs.mkdirSync(join(run.control.path, "requested"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return undefined;
  }
  // 이 실행의 첫 소유자만 실제 경로를 만든다. EEXIST인 외부 경로에는 쓰지 않는다.
  const root = join(tmpdir(), run.name);
  if (!isAbsolute(root)) throw new Error("시험 임시 루트에는 절대 경로가 필요합니다.");
  fs.writeFileSync(join(run.control.path, "location"), root, { flag: "wx", mode: 0o600 });
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(join(root, run.marker));
  fs.mkdirSync(join(run.control.path, "ready-" + directory(root).identity));
  return { ...run, root };
}

function ready(run: Run) {
  check(run.control);
  return fs.readdirSync(run.control.path).some((name) => name.startsWith("ready-"));
}

function joinRoot(run: Run) {
  check(run.control);
  const active = readActiveRun(run);
  checkRoot(active);
  return active;
}

function newTicket(run: ActiveRun) {
  check(run.control);
  checkRoot(run);
  const ticket = directory(fs.mkdtempSync(join(run.root, "case-")));
  fs.mkdirSync(join(run.control.path, basename(ticket.path) + "." + ticket.identity));
  return ticket;
}

async function ensureRoot(run: Run): Promise<ActiveRun> {
  const claimed = claimRoot(run);
  if (claimed) return claimed;
  await waitFor(() => ready(run));
  return joinRoot(run);
}

function removeKnownFolders(parent: string, pending: Map<string, Directory>, emptyOnly: boolean) {
  // 본문이 먼저 지운 폴더는 건너뛴다. 살아 있는 폴더를 모두 확인한 뒤에만 정리한다.
  const present = fs.readdirSync(parent).map((name) => {
    const dir = pending.get(name);
    if (!dir) throw new Error(`등록하지 않은 임시 폴더 항목입니다: ${join(parent, name)}`);
    check(dir);
    return dir;
  });
  for (const dir of present) {
    check(dir);
    if (emptyOnly) fs.rmdirSync(dir.path);
    else fs.rmSync(dir.path, { recursive: true });
    pending.delete(basename(dir.path));
  }
}

function createRunCase(run: ActiveRun) {
  const ticket = newTicket(run);
  function checkOwner() {
    check(run.control);
    checkRoot(run);
    check(ticket);
  }

  const root = join(ticket.path, "resources");
  let allocated: Directory;
  try {
    fs.mkdirSync(root, { mode: 0o700 });
    allocated = directory(root);
  } catch (cause) {
    try {
      checkOwner();
      if (fs.readdirSync(ticket.path).length === 0) fs.mkdirSync(join(ticket.path, "released"));
    } catch (cleanupError) {
      console.warn(`생성 중이던 시험 사례 ${ticket.path}를 정리하지 못했습니다.`, cleanupError);
    }
    throw cause;
  }
  let folders: Map<string, Directory> | undefined;
  let foldersReady = false;
  let next = 0;
  const unbound = new Set<number>();
  let removed = false;
  let released = false;

  return {
    root,
    createBaseAndVault() {
      checkOwner();
      check(allocated);
      if (folders) throw new Error("이미 사례 폴더를 준비했습니다.");
      folders = new Map();
      for (const name of ["base", "vault"]) {
        const path = join(root, name);
        fs.mkdirSync(path);
        folders.set(name, directory(path));
      }
      foldersReady = true;
    },
    reserve(kind: "node" | "daemon-group") {
      checkOwner();
      if (removed) throw new Error("회수한 사례에 자식을 추가할 수 없습니다.");
      const id = ++next;
      fs.mkdirSync(join(ticket.path, `${kind}-${id}`));
      unbound.add(id);
      return () => {
        unbound.delete(id);
      };
    },
    removeAfterClose() {
      if (released) return;
      checkOwner();
      if (unbound.size) throw new Error(`생성한 자식의 핸들을 확인하지 못했습니다: ${root}`);
      if (!removed) {
        check(allocated);
        if (folders) {
          removeKnownFolders(root, folders, !foldersReady);
          fs.rmdirSync(root);
        } else fs.rmSync(root, { recursive: true });
        removed = true;
      } else if (fs.lstatSync(root, { throwIfNoEntry: false })) {
        throw new Error(`회수한 경로가 다시 생겼습니다: ${root}`);
      }
      fs.mkdirSync(join(ticket.path, "released"));
      released = true;
    },
  };
}

export type RunCase = ReturnType<typeof createRunCase>;

export async function openRunCase(descriptor: Run) {
  return createRunCase(await ensureRoot(descriptor));
}

function ensureRootSync(run: Run) {
  const claimed = claimRoot(run);
  if (claimed) return claimed;
  if (!ready(run)) {
    // 최초 생성자는 동기 호출 안에서 ready를 게시한다. 다른 워커가 선점한 짧은 구간만 기다린다.
    const deadline = performance.now() + 8_000;
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    do {
      if (performance.now() >= deadline)
        throw new Error("다른 워커의 실행 루트 준비 시간이 지났습니다.");
      Atomics.wait(sleep, 0, 0, 5);
    } while (!ready(run));
  }
  return joinRoot(run);
}

export function openRunCaseSync(descriptor: Run | undefined) {
  if (!descriptor) throw new Error("임시 폴더를 만들 시험 실행이 등록되지 않았습니다.");
  return createRunCase(ensureRootSync(descriptor));
}

/** 동기 픽스처의 두 경로는 각각 mkdtemp로 만든 형제 디렉터리다. 한 호출이 한 표를 소유한다. */
export function openFixturePair(descriptor: Run | undefined, prefix: string) {
  if (!descriptor) throw new Error("임시 폴더를 만들 시험 실행이 등록되지 않았습니다.");
  if (basename(prefix + "base-") !== prefix + "base-" || prefix.includes("\0"))
    throw new Error("임시 폴더 접두사는 파일명 안에서만 사용할 수 있습니다.");
  const run = ensureRootSync(descriptor);
  const ticket = newTicket(run);
  const pending = new Map<string, Directory>();
  const create = (kind: string) => {
    const dir = directory(fs.mkdtempSync(join(ticket.path, prefix + kind + "-")));
    pending.set(basename(dir.path), dir);
    return dir.path;
  };
  let released = false;
  function release(emptyOnly: boolean) {
    if (released) return;
    check(run.control);
    checkRoot(run);
    check(ticket);
    removeKnownFolders(ticket.path, pending, emptyOnly);
    fs.mkdirSync(join(ticket.path, "released"));
    released = true;
  }
  try {
    return { base: create("base"), vaultRoot: create("vault"), release: () => release(false) };
  } catch (cause) {
    const errors = [cause];
    try {
      release(true);
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    if (errors.length > 1)
      throw new AggregateError(errors, `생성 중인 임시 폴더를 보존했습니다: ${ticket.path}`, {
        cause,
      });
    throw cause;
  }
}

const childName = /^(?:node|daemon-group)-[1-9][0-9]*$/;

function inspect(descriptor: Run, owner: ReturnType<typeof registerRunOwner>) {
  check(descriptor.control);
  owner.check();
  const controls = fs
    .readdirSync(descriptor.control.path)
    .filter((name) => name !== ownerFile)
    .sort();
  if (!controls.length) {
    owner.remove();
    fs.rmdirSync(descriptor.control.path);
    return;
  }
  if (!controls.includes("requested") || !controls.includes("location"))
    throw new Error(`실행 루트 할당을 확인하지 못했습니다: ${descriptor.control.path}`);
  const run = readActiveRun(descriptor);
  const physical = checkRoot(run);
  const ready = "ready-" + physical.identity;
  const cases = controls.flatMap((entry) => {
    const match = caseRecord.exec(entry);
    return match ? [{ entry, name: match[1]!, identity: match[2]! }] : [];
  });
  if (!controls.includes(ready) || controls.length !== cases.length + 3)
    throw new Error(`실행 등록 기록을 확인할 수 없습니다: ${run.control.path}`);
  const known = new Set([run.marker, ...cases.map((item) => item.name)]);
  const findings = fs.readdirSync(run.root).filter((name) => !known.has(name));
  const tickets: { path: string; entries: string[] }[] = [];
  for (const { entry, name, identity } of cases) {
    directory(join(run.control.path, entry));
    const path = join(run.root, name);
    check({ path, identity });
    const entries = fs.readdirSync(path).sort();
    if (!entries.includes("released"))
      findings.push(
        `사례 회수 미확인: ${path} [${entries.filter((entry) => childName.test(entry)).join(", ")}]`,
      );
    for (const entry of entries) {
      if (entry !== "released" && !childName.test(entry)) findings.push(join(path, entry));
      else directory(join(path, entry));
    }
    tickets.push({ path, entries });
  }
  if (findings.length) throw new Error([run.root, ...findings].join("\n"));
  // 내용이 모두 확인된 빈 기록 디렉터리만 지운다. 잔존 경로와 PID는 회수 권한이 아니다.
  for (const ticket of tickets) {
    for (const entry of ticket.entries) fs.rmdirSync(join(ticket.path, entry));
    fs.rmdirSync(ticket.path);
  }
  fs.rmdirSync(join(run.root, run.marker));
  fs.rmdirSync(run.root);
  for (const name of [...cases.map((item) => item.entry), ready, "requested"])
    fs.rmdirSync(join(run.control.path, name));
  fs.unlinkSync(join(run.control.path, "location"));
  owner.remove();
  fs.rmdirSync(run.control.path);
}

export default function setup(project: TestProject) {
  const finish = observeWorktree(project.config.root);
  const control = directory(fs.mkdtempSync(join(project.config.root, ".adde-test-run-")));
  const run = {
    control,
    name: "adde-test-" + randomUUID(),
    marker: ".owner-" + randomUUID(),
  };
  let owner: ReturnType<typeof registerRunOwner> | undefined;
  try {
    owner = registerRunOwner(run);
    reportPriorRuns(project.config.root, run, owner.supported);
    project.provide("addeOwnedRun", run);
    const registered = owner;
    return () =>
      finish(() => {
        try {
          inspect(run, registered);
        } finally {
          registered.close();
        }
      });
  } catch (error) {
    const errors = [error];
    try {
      check(control);
      owner?.remove();
      fs.rmdirSync(control.path);
    } catch (cleanup) {
      errors.push(cleanup);
    } finally {
      owner?.close();
    }
    if (errors.length > 1)
      throw new AggregateError(errors, "시험 실행 등록 실패 후 제어 기록을 보존했습니다.", {
        cause: error,
      });
    throw error;
  }
}
