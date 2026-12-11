import { createHash } from "node:crypto";
import fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Run } from "./run-ownership.js";

// 실행 중인 다른 순수 시험의 제어 기록이 Git 미추적 파일 경고에 섞이지 않게 한다.
export const ownerFile = "run-owner.log";
export const caseRecord = /^(case-[A-Za-z0-9]{6})\.(\d+-\d+--?\d+)$/;
const controlName = /^\.adde-test-run-[A-Za-z0-9]{6}$/;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const runName = new RegExp("^adde-test-" + uuid + "$");
const markerName = new RegExp("^\\.owner-" + uuid + "$");
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
// Darwin sys/fcntl.h. Node는 이 두 플래그를 이름으로 내보내지 않는다.
const shared = 0x10;
const exclusive = 0x20;

export function identity(stat: fs.BigIntStats) {
  return `${stat.dev}-${stat.ino}-${stat.birthtimeNs}`;
}

function checkFile(stat: fs.BigIntStats, expected: string) {
  if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== expected)
    throw new Error("시험 실행의 소유 기록이 교체되었습니다.");
}

function tryShared(path: string, expected: string): "running" | "ended" | "unknown" {
  let fd: number;
  try {
    fd = fs.openSync(path, readFlags | shared);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EAGAIN" || code === "EWOULDBLOCK" ? "running" : "unknown";
  }
  try {
    checkFile(fs.fstatSync(fd, { bigint: true }), expected);
    return "ended";
  } finally {
    fs.closeSync(fd);
  }
}

/** 유일한 배타 잠금은 globalSetup이 갖는다. 별도의 읽기 핸들들은 서로를 막지 않는다. */
export function registerRunOwner(run: Run) {
  const project = fs.lstatSync(dirname(run.control.path), { bigint: true });
  const root = join(tmpdir(), run.name);
  if (!project.isDirectory() || !isAbsolute(root))
    throw new Error("시험 작업본과 임시 루트가 필요합니다.");
  const path = join(run.control.path, ownerFile);
  const writer = fs.openSync(path, "wx", 0o600);
  let file: string;
  let lock: number | undefined;
  const check = () => checkFile(fs.lstatSync(path, { bigint: true }), file);
  const remove = () => {
    check();
    fs.unlinkSync(path);
  };
  const close = () => {
    if (lock !== undefined) {
      fs.closeSync(lock);
      lock = undefined;
    }
  };
  try {
    file = identity(fs.fstatSync(writer, { bigint: true }));
    let supported = false;
    if (process.platform === "darwin") {
      try {
        lock = fs.openSync(path, readFlags | exclusive);
      } catch {
        // 잠금을 지원하지 않거나 획득할 수 없으면 물리적 파일만 등록한다.
        // 아래 check()가 원래 파일인지 다시 확인한다.
      }
      if (lock !== undefined) {
        checkFile(fs.fstatSync(lock, { bigint: true }), file);
        supported = tryShared(path, file) === "running";
        if (!supported) close();
      }
    }
    check();
    fs.writeFileSync(
      writer,
      JSON.stringify({
        version: 2,
        project: identity(project),
        control: run.control.identity,
        file,
        name: run.name,
        marker: run.marker,
        root,
        host: hostname(),
        lock: supported ? "darwin-flock" : "unavailable",
      }),
    );
    return { supported, check, remove, close };
  } catch (cause) {
    const errors = [cause];
    try {
      remove();
    } catch (cleanup) {
      errors.push(cleanup);
    } finally {
      close();
    }
    if (errors.length > 1)
      throw new AggregateError(errors, "시험 실행 소유 기록을 준비하지 못했습니다.", { cause });
    throw cause;
  } finally {
    fs.closeSync(writer);
  }
}

function readRecord(path: string, before = fs.lstatSync(path, { bigint: true })) {
  if (!before.isFile() || before.nlink !== 1n) throw new Error("일반 시험 기록이 아닙니다.");
  const fd = fs.openSync(path, readFlags);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    checkFile(stat, identity(before));
    if (stat.size <= 0n || stat.size > 4096n)
      throw new Error("시험 기록의 형식 또는 길이를 확인하지 못했습니다.");
    const buffer = Buffer.alloc(Number(stat.size));
    if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length)
      throw new Error("시험 기록을 끝까지 읽지 못했습니다.");
    return {
      text: buffer.toString("utf8"),
      file: identity(stat),
      hash: createHash("sha256").update(buffer).digest("hex"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readRegisteredRunRoot(run: Run): string {
  const record = readRecord(join(run.control.path, ownerFile));
  const data = JSON.parse(record.text);
  if (
    data?.version !== 2 ||
    data.file !== record.file ||
    data.control !== run.control.identity ||
    data.name !== run.name ||
    data.marker !== run.marker ||
    data.root !== join(tmpdir(), run.name)
  )
    throw new Error("실행 위치가 등록한 디렉터리와 다릅니다.");
  return data.root;
}

type Resources =
  | { status: "none-registered" | "unverified" }
  | { status: "legacy-claim"; root: string; identity: string; cases: string[] }
  | { status: "registered"; root: string; identity: string; marker: string; cases: string[] };

function registration(
  control: string,
  owner?: Pick<Run, "name" | "marker"> & { version: number; root?: string },
): Resources {
  const entries = fs.readdirSync(control).filter((item) => item !== ownerFile);
  if (!entries.length) return { status: "none-registered" };
  const ready = entries.find((item) => /^ready-\d+-\d+--?\d+$/.test(item));
  const cases = entries.filter((item) => caseRecord.test(item)).sort();
  const hasRegisteredRoot = owner?.version === 2;
  const required = hasRegisteredRoot ? ["requested"] : ["requested", "location"];
  if (
    !ready ||
    !required.every((entry) => entries.includes(entry)) ||
    new Set(cases.map((entry) => entry.split(".")[0])).size !== cases.length ||
    entries.length !== cases.length + 1 + required.length
  )
    return { status: "unverified" };
  const root = hasRegisteredRoot ? owner.root! : readRecord(join(control, "location")).text;
  const name = basename(root);
  if (
    !isAbsolute(root) ||
    root.includes("\0") ||
    !runName.test(name) ||
    (owner && name !== owner.name) ||
    root !== join(dirname(root), name) ||
    ![ready, "requested", ...cases].every((entry) =>
      fs.lstatSync(join(control, entry)).isDirectory(),
    )
  )
    return { status: "unverified" };
  // 경로는 등록 정보다. 이전 실행의 TMPDIR이나 자식에는 접근하지 않는다.
  const claim = { root, identity: ready.slice("ready-".length), cases };
  return owner
    ? { status: "registered", marker: owner.marker, ...claim }
    : { status: "legacy-claim", ...claim };
}

type Execution = ReturnType<typeof tryShared>;
interface Finding {
  control: string;
  ownership: "registered" | "unconfirmed";
  execution: Execution;
  proof?: { control: string; file: string; hash: string };
  childTermination?: "unconfirmed";
  reason: string;
  resources: Resources;
}

function previous(
  root: string,
  control: string,
  current: Run,
  supported: boolean,
): Finding | undefined {
  const path = join(root, control);
  const unconfirmed = (reason: string): Finding => ({
    control,
    ownership: "unconfirmed",
    execution: "unknown",
    reason,
    resources: { status: "unverified" },
  });
  try {
    const dir = fs.lstatSync(path, { bigint: true });
    if (!dir.isDirectory()) return unconfirmed("control-type");
    if (dir.uid !== BigInt(process.geteuid?.() ?? -1) || (dir.mode & 0o077n) !== 0n)
      return unconfirmed("control-permissions");
    const owner = join(path, ownerFile);
    const entry = fs.lstatSync(owner, { bigint: true, throwIfNoEntry: false });
    if (!entry) {
      const resources = registration(path);
      if (resources.status === "legacy-claim")
        return { ...unconfirmed("legacy-layout"), resources };
      return unconfirmed("owner-record-missing");
    }
    if (!entry.isFile() || entry.uid !== dir.uid || (entry.mode & 0o077n) !== 0n)
      return unconfirmed("owner-file-type-or-permissions");
    const record = readRecord(owner, entry);
    const data = JSON.parse(record.text);
    if (
      (data?.version !== 1 && data?.version !== 2) ||
      data.control !== identity(dir) ||
      data.file !== record.file ||
      typeof data.name !== "string" ||
      !runName.test(data.name) ||
      typeof data.marker !== "string" ||
      !markerName.test(data.marker) ||
      typeof data.host !== "string" ||
      !["darwin-flock", "unavailable"].includes(data.lock)
    )
      return unconfirmed("record-mismatch");
    if (data.version === 2) {
      const project = fs.lstatSync(root, { bigint: true });
      if (!project.isDirectory() || data.project !== identity(project))
        return unconfirmed("worktree-mismatch");
      if (typeof data.root !== "string") return unconfirmed("root-registration-missing");
    }
    let resources: Resources;
    try {
      resources = registration(path, data);
    } catch {
      resources = { status: "unverified" };
    }
    const local =
      data.host === hostname() && current.control.identity.split("-")[0] === dir.dev.toString();
    const execution =
      local && supported && data.lock === "darwin-flock"
        ? tryShared(owner, record.file)
        : "unknown";
    checkFile(fs.lstatSync(owner, { bigint: true }), record.file);
    if (identity(fs.lstatSync(path, { bigint: true })) !== data.control)
      return unconfirmed("control-replaced");
    return {
      control,
      ownership: "registered",
      ...(data.version === 2 && {
        proof: { control: data.control, file: record.file, hash: record.hash },
      }),
      execution,
      // globalSetup의 잠금 해제로 확인되는 것은 관리자 상태뿐이다.
      ...(execution === "ended" && { childTermination: "unconfirmed" }),
      reason:
        execution === "running"
          ? "exclusive-lock-held"
          : execution === "ended"
            ? data.version === 2
              ? "exclusive-lock-released"
              : "worktree-origin-unverified"
            : "lock-unconfirmed",
      resources,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        if (!fs.lstatSync(path, { throwIfNoEntry: false })) return undefined;
      } catch {
        // 제어 경로 자체가 사라진 것을 확인한 경우만 건너뛴다.
      }
    }
    return unconfirmed("unreadable-or-replaced");
  }
}

export { controlName, exclusive, markerName, previous, readFlags, readRecord, runName, shared };
export type { Finding };

/** 파일 이름과 오류 안의 제어 문자를 터미널에 한 줄로 표시한다. */
export function runDiagnostic(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
