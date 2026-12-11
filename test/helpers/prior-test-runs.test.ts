import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownerFile, reportPriorRuns } from "./prior-test-runs.js";

// test/setup.ts도 이 모듈을 가져온다. 이 시험 파일에서는 메모리 FS로 다시 로드한다.
vi.hoisted(() => vi.resetModules());
const root = join(process.cwd(), ".adde-test-run-memory-example");
const current = {
  control: { path: join(root, ".adde-test-run-New003"), identity: "1-3-3" },
  name: "adde-test-00000000-0000-4000-8000-000000000003",
  marker: ".owner-00000000-0000-4000-8000-000000000003",
};
interface Entry {
  inode: number;
  text?: string;
  mode?: bigint;
}
const tree = new Map<string, Entry>();
const descriptors = new Map<number, Entry>();
const accessed: string[] = [];
const probes: string[] = [];
// 같은 숫자 PID의 새 프로세스는 이전 프로세스가 보유한 파일 잠금을 상속하지 않는다.
const locks = new Map<number, string>();
const denied = new Set<string>();
let duringProbe: ((path: string) => void) | undefined;
let next = 0;
function error(code: string) {
  return Object.assign(new Error(code), { code });
}
function put(path: string, text?: string) {
  const entry = text === undefined ? { inode: ++next } : { inode: ++next, text };
  tree.set(path, entry);
  return entry;
}
function stat(entry: Entry) {
  return {
    dev: 1n,
    ino: BigInt(entry.inode),
    birthtimeNs: BigInt(entry.inode),
    nlink: 1n,
    uid: BigInt(process.geteuid?.() ?? -1),
    mode: entry.mode ?? (entry.text === undefined ? 0o700n : 0o600n),
    size: BigInt(Buffer.byteLength(entry.text ?? "")),
    isDirectory: () => entry.text === undefined,
    isFile: () => entry.text !== undefined,
  };
}
function get(path: string) {
  accessed.push(path);
  const entry = tree.get(path);
  if (!entry) throw error("ENOENT");
  return entry;
}
// 이 파일은 조회와 보고만 모델링한다. 실제 회수는 격리 파일시스템의 전용 시험이 다룬다.
vi.mock("./reclaim-released-runs.js", () => ({ reclaimPriorRuns: () => [] }));
vi.mock("node:os", () => ({ hostname: () => "fixture-host", tmpdir: () => "/test-tmp" }));
vi.mock("node:fs", () => ({
  default: {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 256, O_NONBLOCK: 1024 },
    lstatSync(path: string, options: { throwIfNoEntry?: boolean } = {}) {
      if (options.throwIfNoEntry === false && !tree.has(path)) return undefined;
      return stat(get(path));
    },
    readdirSync(path: string) {
      get(path);
      return [...tree.keys()].filter((p) => dirname(p) === path).map((p) => basename(p));
    },
    openSync(path: string, flags: number) {
      const entry = get(path);
      if (flags & 0x10) {
        probes.push(path);
        duringProbe?.(path);
        if (denied.has(path)) throw error("EACCES");
        if (locks.has(entry.inode)) throw error("EWOULDBLOCK");
      }
      descriptors.set(++next, entry);
      return next;
    },
    fstatSync: (fd: number) => stat(descriptors.get(fd)!),
    readSync(fd: number, buffer: Buffer) {
      return Buffer.from(descriptors.get(fd)!.text!).copy(buffer);
    },
    closeSync: (fd: number) => descriptors.delete(fd),
  },
}));

function control(suffix: string) {
  const path = join(root, ".adde-test-run-" + suffix);
  const dir = put(path);
  return { path, identity: `1-${dir.inode}-${dir.inode}` };
}
function registered(suffix: string) {
  const dir = control(suffix);
  const file = join(dir.path, ownerFile);
  const entry = put(file, "");
  const data = {
    version: 1,
    host: "fixture-host",
    lock: "darwin-flock",
    control: dir.identity,
    file: `1-${entry.inode}-${entry.inode}`,
    name: "adde-test-00000000-0000-4000-8000-000000" + suffix,
    marker: ".owner-00000000-0000-4000-8000-000000" + suffix,
  };
  entry.text = JSON.stringify(data);
  return { dir, file, entry, data };
}
function inspect(supported = true) {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  warn.mockClear();
  reportPriorRuns(root, current, supported);
  return warn.mock.calls.map(([line, error]) => {
    if (error) throw error;
    const prefix = "이전 Vitest globalSetup의 등록 및 종료 판정 ";
    expect(line.startsWith(prefix)).toBe(true);
    return JSON.parse(line.slice(prefix.length));
  });
}

beforeEach(() => {
  next = 0;
  tree.clear();
  descriptors.clear();
  locks.clear();
  denied.clear();
  accessed.length = 0;
  probes.length = 0;
  duringProbe = undefined;
  put(root);
  put(current.control.path);
});
afterEach(() => {
  expect(descriptors.size).toBe(0);
  vi.restoreAllMocks();
});

it("중단된 실행과 같은 PID로 교체된 실행을 파일 잠금으로 구별하고 두 사례의 자료를 보존한다", () => {
  const old = registered("000001");
  const live = registered("000002");
  const untouchedRoot = "/different-tmp/" + old.data.name;
  for (const peer of [old, live]) {
    put(join(peer.dir.path, "location"), "/different-tmp/" + peer.data.name);
    for (const tag of ["requested", "ready-1-42-42", "case-a00001.1-43-43"])
      put(join(peer.dir.path, tag));
  }
  put(untouchedRoot);
  put(join(untouchedRoot, "example"), "keep");
  locks.set(old.entry.inode, "pid 71, first process");
  locks.delete(old.entry.inode);
  locks.set(live.entry.inode, "pid 71, second process");
  const before = [...tree].map(([path, value]) => [path, { ...value }]);
  const rows = inspect();
  expect(rows.map((row) => [row.control, row.ownership, row.execution])).toEqual([
    [basename(old.dir.path), "registered", "ended"],
    [basename(live.dir.path), "registered", "running"],
  ]);
  expect(rows[0].resources).toEqual({
    status: "registered",
    root: untouchedRoot,
    identity: "1-42-42",
    marker: old.data.marker,
    cases: ["case-a00001.1-43-43"],
  });
  expect(rows[1].resources.root).toBe("/different-tmp/" + live.data.name);
  expect(rows[0].childTermination).toBe("unconfirmed");
  expect(rows[1]).not.toHaveProperty("childTermination");
  expect([...tree]).toEqual(before);
  expect(accessed.every((path) => path === root || path.startsWith(root + "/"))).toBe(true);
  expect(accessed).not.toContain(current.control.path);
});

it("예전 형식·PID와 시각만 남은 기록·다른 제어 폴더의 복사본을 소유 미확인으로 보존한다", () => {
  const old = control("Old001");
  const oldRoot = "/outside/adde-test-00000000-0000-4000-8000-000000000001";
  put(join(old.path, "location"), oldRoot);
  for (const tag of ["requested", "ready-1-42-42"]) put(join(old.path, tag));
  const pid = control("Old002");
  put(join(pid.path, ownerFile), '{"pid":71,"timestamp":1}');
  const good = registered("000003");
  const copied = control("Copy01");
  put(join(copied.path, ownerFile), good.entry.text!);
  const sharedFolder = registered("000004");
  tree.get(sharedFolder.dir.path)!.mode = 0o777n;
  control("New001");
  const before = structuredClone(tree);
  const rows = inspect();
  expect(rows.map((row) => [row.ownership, row.execution, row.reason])).toEqual([
    ["unconfirmed", "unknown", "legacy-layout"],
    ["unconfirmed", "unknown", "record-mismatch"],
    ["registered", "ended", "worktree-origin-unverified"],
    ["unconfirmed", "unknown", "record-mismatch"],
    ["unconfirmed", "unknown", "control-permissions"],
    ["unconfirmed", "unknown", "owner-record-missing"],
  ]);
  expect(rows[0].resources).toEqual({
    status: "legacy-claim",
    root: oldRoot,
    identity: "1-42-42",
    cases: [],
  });
  expect(accessed).not.toContain(oldRoot);
  expect(probes).toEqual([good.file]);
  expect(rows.filter((row) => "childTermination" in row)).toEqual([
    expect.objectContaining({
      control: basename(good.dir.path),
      childTermination: "unconfirmed",
      resources: { status: "none-registered" },
    }),
  ]);
  expect(tree).toEqual(before);
});

it("호스트·잠금 지원·접근 권한과 불완전한 자원 등록을 각각 판정한다", () => {
  const partial = registered("000001");
  put(join(partial.dir.path, "requested"));
  const foreign = registered("000002");
  foreign.entry.text = JSON.stringify({ ...foreign.data, host: "other" });
  const unsupported = registered("000003");
  unsupported.entry.text = JSON.stringify({ ...unsupported.data, lock: "unavailable" });
  const unreadable = registered("000004");
  denied.add(unreadable.file);
  const rows = inspect();
  expect(rows.map((r) => [r.ownership, r.execution, r.resources.status])).toEqual([
    ["registered", "ended", "unverified"],
    ["registered", "unknown", "none-registered"],
    ["registered", "unknown", "none-registered"],
    ["registered", "unknown", "none-registered"],
  ]);
  expect(probes).toEqual([partial.file, unreadable.file]);
  expect(rows.filter((r) => "childTermination" in r).map((r) => r.control)).toEqual([
    basename(partial.dir.path),
  ]);
  probes.length = 0;
  expect(inspect(false).every((row) => row.execution === "unknown")).toBe(true);
  expect(probes).toEqual([]);
});

it("열거 실패와 이전 기록이 없는 실행을 구별한다", () => {
  expect(inspect()).toEqual([]);
  expect(accessed).toEqual([root]);
  tree.delete(root);
  reportPriorRuns(root, current, true);
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining("조회하지 못했습니다"),
    expect.any(Error),
  );
});

it("판정 도중 교체된 파일의 잠금을 새 파일에 귀속시키지 않고 정상 종료한 이웃은 건너뛴다", () => {
  const replaced = registered("000001");
  const retired = registered("000002");
  locks.set(replaced.entry.inode, "still held");
  duringProbe = (path) => {
    if (path === replaced.file) put(path, replaced.entry.text!);
    if (path === retired.file) {
      tree.delete(path);
      tree.delete(retired.dir.path);
    }
  };
  expect(inspect().map((r) => [r.control, r.ownership, r.execution])).toEqual([
    [basename(replaced.dir.path), "unconfirmed", "unknown"],
  ]);
  expect(tree.get(replaced.file)?.text).toBe(replaced.entry.text);
});
