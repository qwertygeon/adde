import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";

export const recoveryEnv = "ADDE_TEST_DAEMON_RECOVERY";
export const slotName = /^\.adde-daemon-[a-f0-9-]{36}$/;
export const workerFile = "worker.log";
export const daemonFile = "daemon.log";
export const requestName = "stop-request";
export const receiptFile = "stopped.log";
const read = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
// Darwin sys/fcntl.h. These locks follow the lifetime of the open descriptor.
export const exclusive = 0x20;
const shared = 0x10;
const lifetimeCheckMs = 250;

export function physicalId(stat: fs.BigIntStats) {
  return `${stat.dev}-${stat.ino}-${stat.birthtimeNs}`;
}

function isPrivate(stat: fs.BigIntStats) {
  return stat.uid === BigInt(process.geteuid?.() ?? -1) && !(stat.mode & 0o077n);
}

export function ownedDirectory(path: string, expected?: string, privateMode = true) {
  const stat = fs.lstatSync(path, { bigint: true });
  const actual = physicalId(stat);
  if (
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (privateMode && !isPrivate(stat)) ||
    fs.realpathSync.native(path) !== path ||
    (expected !== undefined && actual !== expected)
  )
    throw new Error(`전용 시험 디렉터리 미확인 ${path}`);
  return actual;
}

function checkedFile(stat: fs.BigIntStats, path: string, expected?: string, privateMode = true) {
  const actual = physicalId(stat);
  if (
    !stat.isFile() ||
    stat.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (privateMode && !isPrivate(stat)) ||
    stat.nlink !== 1n ||
    (expected !== undefined && expected !== actual)
  )
    throw new Error(`전용 시험 기록 미확인 ${path}`);
  return actual;
}

export function readLease(path: string, expected?: string, privateMode = true) {
  const file = checkedFile(fs.lstatSync(path, { bigint: true }), path, expected, privateMode);
  const fd = fs.openSync(path, read);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    checkedFile(stat, path, file, privateMode);
    if (stat.size > 4096n) throw new Error(`시험 기록 길이 초과 ${path}`);
    const bytes = Buffer.alloc(Number(stat.size));
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
      throw new Error(`시험 기록을 끝까지 읽지 못함 ${path}`);
    return { file, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

export function lockHeld(path: string, expected: string) {
  checkedFile(fs.lstatSync(path, { bigint: true }), path, expected);
  let fd: number;
  try {
    fd = fs.openSync(path, read | shared);
  } catch (error) {
    if (["EAGAIN", "EWOULDBLOCK"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      checkedFile(fs.lstatSync(path, { bigint: true }), path, expected);
      return true;
    }
    throw error;
  }
  try {
    checkedFile(fs.fstatSync(fd, { bigint: true }), path, expected);
    checkedFile(fs.lstatSync(path, { bigint: true }), path, expected);
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

export interface DaemonBinding {
  version: 1;
  manager: string;
  managerFile: string;
  managerHash: string;
  root: string;
  marker: string;
  ticket: string;
  resources: string;
  base: string;
  slot: string;
  worker: string;
  daemon: string;
}

export interface DaemonReady {
  worker: string;
  pid: number;
}

function preload() {
  const raw = process.env[recoveryEnv];
  delete process.env[recoveryEnv];
  if (process.platform !== "darwin" || !raw || process.argv[2] !== "__daemon")
    throw new Error("시험 데몬의 종료 요청 등록을 확인하지 못했습니다.");
  const { path, worker, hash } = JSON.parse(raw) as { path: string; worker: string; hash: string };
  const workerPath = join(path, workerFile);
  const record = readLease(workerPath, worker);
  if (record.hash !== hash) throw new Error("시험 워커의 최초 등록 내용이 다릅니다.");
  const binding = JSON.parse(record.bytes.toString()) as DaemonBinding;
  ownedDirectory(path, binding.slot);
  if (binding.version !== 1 || binding.worker !== worker || !lockHeld(workerPath, worker))
    throw new Error("시험 데몬을 시작한 워커의 잠금을 확인하지 못했습니다.");
  const base = dirname(path);
  const projectName = process.argv[3];
  if (!projectName || !/^[A-Za-z0-9_-]+$/.test(projectName)) return;
  const config = process.env.ADDE_HOME;
  if (!config || fs.realpathSync.native(config) !== base)
    throw new Error("시험 데몬의 설정 경로가 등록과 다릅니다.");
  ownedDirectory(base, binding.base, false);
  const project = join(base, "projects", projectName);
  if (!fs.existsSync(project)) return;
  ownedDirectory(project, undefined, false);
  // 원 워커가 먼저 끝나면 그 워커가 읽던 출력 파이프도 닫힌다.
  // 이 경우의 EPIPE만 시험 데몬의 부팅과 정상 종료를 가로막지 않게 한다.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      try {
        if (
          error.code === "EPIPE" &&
          readLease(workerPath, worker).hash === hash &&
          !lockHeld(workerPath, worker)
        )
          return;
      } catch {
        // 원 워커가 끝났음을 증명할 수 없으면 기존 오류 경로에 맡긴다.
      }
      throw error;
    });
  }
  const runtime = join(project, "runtime", "runtime.json");
  const bootReport = join(project, "daemon-boot-report.json");
  const before = (file: string) => {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && physicalId(stat);
  };
  const priorRuntime = before(runtime);
  const priorReport = before(bootReport);

  const daemonPath = join(path, daemonFile);
  const fd = fs.openSync(
    daemonPath,
    fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | exclusive,
  );
  const daemon = checkedFile(fs.fstatSync(fd, { bigint: true }), daemonPath, binding.daemon);
  checkedFile(fs.lstatSync(daemonPath, { bigint: true }), daemonPath, daemon);
  if (fs.fstatSync(fd).size !== 0) throw new Error("이미 기동한 시험 데몬 등록입니다.");
  const request = join(path, requestName);
  let requested = false;
  let bootRecorded = false;
  function recordBoot() {
    try {
      ownedDirectory(project, undefined, false);
      ownedDirectory(dirname(runtime), undefined, false);
      const liveness = readLease(runtime, undefined, false);
      const report = readLease(bootReport, undefined, false);
      const state = JSON.parse(liveness.bytes.toString());
      const boot = JSON.parse(report.bytes.toString());
      if (
        liveness.file === priorRuntime ||
        report.file === priorReport ||
        state.v !== 1 ||
        state.pid !== process.pid ||
        boot.v !== 1 ||
        !Number.isSafeInteger(boot.bootId) ||
        boot.bootId < 1 ||
        !(Date.parse(boot.bootedAt) >= Date.parse(state.startedAt)) ||
        !process.listenerCount("SIGTERM")
      )
        return false;
      ownedDirectory(path, binding.slot);
      checkedFile(fs.lstatSync(daemonPath, { bigint: true }), daemonPath, daemon);
      if (fs.fstatSync(fd).size !== 0) return false;
      fs.writeFileSync(fd, JSON.stringify({ worker, pid: process.pid } satisfies DaemonReady));
      return true;
    } catch {
      return false;
    }
  }
  const lifetime = setInterval(() => {
    if (!bootRecorded) bootRecorded = recordBoot();
    if (!bootRecorded || !process.listenerCount("SIGTERM")) return;
    try {
      if (lockHeld(workerPath, worker) || lockHeld(binding.manager, binding.managerFile)) return;
      ownedDirectory(base, binding.base, false);
      ownedDirectory(path, binding.slot);
      if (
        readLease(binding.manager, binding.managerFile).hash !== binding.managerHash ||
        readLease(workerPath, worker).hash !== hash
      )
        return;
      checkedFile(fs.lstatSync(daemonPath, { bigint: true }), daemonPath, daemon);
      try {
        fs.mkdirSync(request, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      ownedDirectory(request);
    } catch {
      // 소유나 요청을 확인할 수 없으면 다음 확인을 기다린다.
      return;
    }
    requested = true;
    clearInterval(lifetime);
    process.emit("SIGTERM", "SIGTERM");
  }, lifetimeCheckMs).unref();
  process.once("exit", (code) => {
    clearInterval(lifetime);
    if (!requested || code !== 0) return;
    try {
      ownedDirectory(path, binding.slot);
      fs.writeFileSync(join(path, receiptFile), JSON.stringify({ worker, pid: process.pid }), {
        flag: "wx",
        mode: 0o600,
      });
    } catch {
      // 수신 영수증을 쓸 수 없으면 후속 실행은 미확인으로 남긴다.
    }
  });
  // 프로세스가 끝나기 전에 이 파일의 잠금을 명시적으로 풀지 않는다.
}

if (new URL(import.meta.url).searchParams.has("owned-daemon")) preload();
