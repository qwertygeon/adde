import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  daemonFile,
  exclusive,
  lockHeld,
  ownedDirectory,
  physicalId,
  readLease,
  receiptFile,
  recoveryEnv,
  requestName,
  slotName,
  workerFile,
  type DaemonBinding,
} from "./daemon-recovery-lease.mjs";
import type { Run } from "./run-ownership.js";
import {
  caseRecord,
  ownerFile,
  previous,
  readRegisteredRunRoot,
  runDiagnostic,
  type Finding,
} from "./test-run-registry.js";
import { waitFor } from "./wait.js";

const id = z.string().regex(/^\d+-\d+--?\d+$/);
const bindingSchema = z.strictObject({
  version: z.literal(1),
  manager: z.string(),
  managerFile: id,
  managerHash: z.string().regex(/^[a-f0-9]{64}$/),
  root: id,
  marker: id,
  ticket: id,
  resources: id,
  base: id,
  slot: id,
  worker: id,
  daemon: id,
});
const readySchema = z.strictObject({ worker: id, pid: z.int().min(2).max(0x7fff_ffff) });
const entry = fileURLToPath(new URL("../../dist/cli/adde.js", import.meta.url));
const preload = new URL("./daemon-recovery-lease.mts?owned-daemon", import.meta.url).href;
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

function inCurrentTemp(path: string) {
  const temp = tmpdir();
  if (resolve(temp) !== temp) throw new Error("시험 임시 상위 경로 미확인");
  const physical = fs.realpathSync.native(temp);
  if (dirname(path) !== temp && dirname(path) !== physical)
    throw new Error("현재 임시 상위 경로 밖의 이전 시험");
  return join(physical, basename(path));
}

function stampCase(root: string, marker: string, ticket: string) {
  const resources = join(ticket, "resources");
  const base = join(resources, "base");
  return {
    root: ownedDirectory(root),
    marker: ownedDirectory(join(root, marker), undefined, false),
    ticket: ownedDirectory(ticket),
    resources: ownedDirectory(resources),
    base: ownedDirectory(base, undefined, false),
  };
}

/** 실제 시험의 데몬만 자기 종료 요청을 받도록 준비한다. 원 워커가 잠금을 소유한다. */
export function registerTestDaemon(
  args: readonly string[],
  base: string,
  fake: string | undefined,
  descriptor: Run | undefined,
) {
  if (
    process.platform !== "darwin" ||
    args.length !== 3 ||
    args[0] !== entry ||
    args[1] !== "__daemon" ||
    fake !== join(base, "fake-acp-agent.mjs") ||
    !descriptor
  )
    return;
  const manager = join(descriptor.control.path, ownerFile);
  const managerRecord = readLease(manager);
  if (JSON.parse(managerRecord.bytes.toString()).lock !== "darwin-flock") return;
  const root = inCurrentTemp(readRegisteredRunRoot(descriptor));
  const canonicalBase = fs.realpathSync.native(base);
  const ticket = dirname(dirname(canonicalBase));
  if (
    dirname(ticket) !== root ||
    basename(canonicalBase) !== "base" ||
    basename(dirname(canonicalBase)) !== "resources"
  )
    throw new Error("시험 데몬 사례 경로 미확인");
  const stamp = stampCase(root, descriptor.marker, ticket);
  if (!caseRecord.test(basename(ticket) + "." + stamp.ticket))
    throw new Error("시험 데몬의 사례 식별자 미확인");
  ownedDirectory(
    join(descriptor.control.path, basename(ticket) + "." + stamp.ticket),
    undefined,
    false,
  );
  ownedDirectory(join(descriptor.control.path, "ready-" + stamp.root), undefined, false);
  const path = join(canonicalBase, ".adde-daemon-" + randomUUID());
  fs.mkdirSync(path, { mode: 0o700 });
  const daemonPath = join(path, daemonFile);
  fs.writeFileSync(daemonPath, "", { flag: "wx", mode: 0o600 });
  const daemon = readLease(daemonPath).file;
  const workerPath = join(path, workerFile);
  const fd = fs.openSync(
    workerPath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | exclusive,
    0o600,
  );
  let open = true;
  const close = () => {
    if (open) {
      open = false;
      fs.closeSync(fd);
    }
  };
  try {
    const worker = physicalId(fs.fstatSync(fd, { bigint: true }));
    if (!lockHeld(workerPath, worker)) throw new Error("시험 워커의 잠금 미확인");
    const binding: DaemonBinding = {
      version: 1,
      manager,
      managerFile: managerRecord.file,
      managerHash: managerRecord.hash,
      ...stamp,
      slot: ownedDirectory(path),
      worker,
      daemon,
    };
    const bytes = JSON.stringify(binding);
    fs.writeFileSync(fd, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    return {
      args: ["--import", preload, ...args],
      env: { [recoveryEnv]: JSON.stringify({ path, worker, hash }) },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errno(error) === "ESRCH") return false;
    throw error;
  }
}

type Outcome = { path: string; state: string; requests: 0 | 1; detail?: string };
type Case = {
  project: string;
  current: Run;
  control: string;
  root: string;
  marker: string;
  ticket: string;
  tag: string;
  rootId: string;
  proof: NonNullable<Finding["proof"]>;
};

async function stopDaemon(path: string, scope: Case, timeoutMs: number): Promise<Outcome> {
  const workerPath = join(path, workerFile);
  const daemonPath = join(path, daemonFile);
  const request = join(path, requestName);
  const receipt = join(path, receiptFile);
  const outcome: Outcome = { path, state: "termination-unconfirmed", requests: 0 };
  try {
    const worker = readLease(workerPath);
    const binding = bindingSchema.parse(JSON.parse(worker.bytes.toString()));
    function recheck() {
      const manager = join(scope.project, scope.control, ownerFile);
      const old = previous(scope.project, scope.control, scope.current, true);
      const stamp = stampCase(scope.root, scope.marker, scope.ticket);
      if (
        old?.execution !== "ended" ||
        old.proof?.file !== scope.proof.file ||
        old.proof.hash !== scope.proof.hash ||
        old.resources.status !== "registered" ||
        !old.resources.cases.includes(scope.tag) ||
        binding.root !== scope.rootId ||
        stamp.root !== binding.root ||
        stamp.marker !== binding.marker ||
        stamp.ticket !== binding.ticket ||
        stamp.resources !== binding.resources ||
        stamp.base !== binding.base ||
        binding.manager !== manager ||
        binding.managerFile !== scope.proof.file ||
        binding.managerHash !== scope.proof.hash ||
        binding.worker !== worker.file ||
        readLease(workerPath, worker.file).hash !== worker.hash
      )
        throw new Error("이전 시험 소유 등록 불일치");
      ownedDirectory(path, binding.slot);
    }
    recheck();
    if (lockHeld(workerPath, worker.file)) return { ...outcome, state: "worker-running" };
    const record = readLease(daemonPath, binding.daemon);
    if (!record.bytes.length) return { ...outcome, detail: "데몬의 준비 근거가 없습니다." };
    const ready = readySchema.parse(JSON.parse(record.bytes.toString()));
    if (ready.worker !== worker.file) throw new Error("시험 데몬을 등록한 워커가 다릅니다.");
    function completed() {
      recheck();
      if (readLease(daemonPath, binding.daemon).hash !== record.hash)
        throw new Error("시험 데몬 등록 교체");
      if (
        !fs.existsSync(receipt) ||
        lockHeld(daemonPath, binding.daemon) ||
        running(ready.pid) ||
        running(-ready.pid)
      )
        return false;
      const reply = readySchema.parse(JSON.parse(readLease(receipt).bytes.toString()));
      if (reply.worker !== ready.worker || reply.pid !== ready.pid)
        throw new Error("시험 데몬의 종료 회신 불일치");
      return true;
    }
    if (completed()) return { ...outcome, state: "already-confirmed" };
    recheck();
    if (lockHeld(workerPath, worker.file)) return { ...outcome, state: "worker-running" };
    const live = lockHeld(daemonPath, binding.daemon) && running(ready.pid) && running(-ready.pid);
    if (!live)
      return completed()
        ? { ...outcome, state: "already-confirmed" }
        : { ...outcome, detail: "살아 있는 원 데몬이나 종료 회신을 확인하지 못했습니다." };
    if (!fs.existsSync(request)) {
      if (readLease(daemonPath, binding.daemon).hash !== record.hash)
        throw new Error("시험 데몬 등록 교체");
      try {
        fs.mkdirSync(request, { mode: 0o700 });
        outcome.requests = 1;
      } catch (error) {
        if (errno(error) !== "EEXIST") throw error;
      }
    }
    ownedDirectory(request);
    // 동시에 시작한 시험은 최초 요청의 대기 한도를 공유한다.
    const elapsed = Math.max(0, Date.now() - fs.lstatSync(request).birthtimeMs);
    const left = timeoutMs - elapsed;
    if (left <= 0) return { ...outcome, detail: "이전 종료 요청의 확인 시간이 지났습니다." };
    await waitFor(completed, { timeoutMs: left, intervalMs: 50 });
    return { ...outcome, state: "group-exit-confirmed" };
  } catch (error) {
    return { ...outcome, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** 종료 요청만 보낸다. 사례의 파일과 해제 기록은 원래 회수 규약에 둔다. */
export async function recoverPriorTestDaemons(
  project: string,
  current: Run,
  findings: Finding[],
  timeoutMs = 7_000,
) {
  if (process.platform !== "darwin") return;
  const pending: Promise<Outcome>[] = [];
  for (const found of findings) {
    if (found.execution !== "ended" || !found.proof || found.resources.status !== "registered")
      continue;
    const { marker, cases, identity } = found.resources;
    for (const tag of cases) {
      const [, name, ticketId] = caseRecord.exec(tag)!;
      try {
        const root = inCurrentTemp(found.resources.root);
        if (!fs.existsSync(root)) continue;
        ownedDirectory(root, identity);
        ownedDirectory(join(root, marker), undefined, false);
        const ticket = join(root, name!);
        if (!fs.existsSync(ticket)) continue;
        ownedDirectory(ticket, ticketId);
        if (fs.existsSync(join(ticket, "released"))) continue;
        const resources = join(ticket, "resources");
        const base = join(resources, "base");
        if (!fs.existsSync(base)) continue;
        ownedDirectory(resources);
        ownedDirectory(base, undefined, false);
        for (const slot of fs.readdirSync(base).filter((n) => slotName.test(n))) {
          pending.push(
            stopDaemon(
              join(base, slot),
              {
                project,
                current,
                control: found.control,
                root,
                marker,
                ticket,
                tag,
                rootId: identity,
                proof: found.proof,
              },
              timeoutMs,
            ),
          );
        }
      } catch (error) {
        console.warn(
          "이전 시험 데몬 확인 보류 " +
            runDiagnostic({
              control: found.control,
              case: name,
              reason: error instanceof Error ? error.message : String(error),
            }),
        );
      }
    }
  }
  for (const outcome of await Promise.all(pending))
    console.warn("이전 시험 데몬 종료 판정 " + runDiagnostic(outcome));
}
