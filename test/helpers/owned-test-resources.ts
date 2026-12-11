import { strictEqual } from "node:assert";
import childProcess, {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithStdioTuple,
} from "node:child_process";
import fs from "node:fs";
import { basename, join } from "node:path";
import { inject, type TestContext } from "vitest";
import { closeChild, withTimeout } from "../../src/engines/acp/lifecycle.js";
import { errCode } from "../../src/shared/errors.js";
import { waitFor } from "./wait.js";
import { openRunCaseSync, type RunCase } from "./run-ownership.js";
import { registerTestDaemon } from "./prior-test-daemons.js";

const TERM_GRACE_MS = 1_000;
// 데몬이 가짜 엔진에 주는 종료 유예 5초와 그 뒤의 정리 시간을 포함한다.
const DAEMON_TERM_GRACE_MS = 6_000;
const CLOSE_TIMEOUT_MS = 2_000;

type OwnedSpawnOptions = SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe"> & {
  env: NodeJS.ProcessEnv;
};
function startNode(args: readonly string[], options: OwnedSpawnOptions) {
  return childProcess.spawn(process.execPath, args, options);
}

interface OwnedChild {
  closed: Promise<void>;
  needsStop: boolean;
  group?: { pid: number | undefined };
  closeRecovery?: () => void;
}

function observeChildClose(
  child: ChildProcess,
  onError: (error: Error) => void,
  onClose: () => void,
) {
  child.on("error", onError);
  return new Promise<void>((resolve) => {
    child.once("close", () => {
      child.off("error", onError);
      onClose();
      resolve();
    });
  });
}

/** 수명 함수 자체의 시험에서는 종료 훅이 사례의 직접 자식 핸들을 독립적으로 회수한다. */
export function spawnOwnedTestNode(onTestFinished: TestContext["onTestFinished"], args: string[]) {
  // spawn이 동기 예외를 던지면 등록한 훅에는 회수할 자식이 없다.
  let cleanup = () => Promise.resolve();
  onTestFinished(() => cleanup(), CLOSE_TIMEOUT_MS);
  const child = childProcess.spawn(process.execPath, args);
  let needsStop = true;
  let firstError: Error | undefined;
  const closed = observeChildClose(
    child,
    (error) => {
      firstError ??= error;
    },
    () => {
      needsStop = false;
    },
  );
  cleanup = async () => {
    if (
      needsStop &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      needsStop = false;
      child.kill("SIGKILL");
    }
    await closed;
    if (firstError) throw firstError;
  };
  return child;
}

export function waitForTestChildReady(child: ChildProcessWithoutNullStreams): Promise<void> {
  const marker = "READY";
  let tail = "";
  return new Promise<void>((resolve, reject) => {
    function detach() {
      child.stdout.off("data", onData);
      child.stdout.off("error", fail);
      child.stdout.off("end", stopped);
      child.stdout.off("close", stopped);
      child.off("error", fail);
      child.off("exit", stopped);
      child.off("close", stopped);
    }
    function fail(error: Error) {
      detach();
      reject(error);
    }
    function stopped() {
      fail(new Error("READY를 읽기 전에 Node 자식 또는 stdout이 종료됐습니다."));
    }
    function onData(chunk: Buffer) {
      const text = tail + chunk.toString();
      if (text.includes(marker)) {
        detach();
        resolve();
      } else {
        tail = text.slice(1 - marker.length);
      }
    }
    child.once("error", fail);
    child.once("exit", stopped);
    child.once("close", stopped);
    child.stdout.once("error", fail);
    child.stdout.once("end", stopped);
    child.stdout.once("close", stopped);
    child.stdout.on("data", onData);
    if (child.exitCode !== null || child.signalCode !== null || child.stdout.destroyed) stopped();
  });
}

function checkedGroupId(pid: number | undefined): number {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) {
    throw new Error("시험 데몬이 소유한 프로세스 그룹 ID를 확인할 수 없습니다.");
  }
  return pid;
}

function waitForGroupExit(pid: number): Promise<void> {
  return waitFor(
    () => {
      try {
        process.kill(-pid, 0);
        return false;
      } catch (error) {
        if (errCode(error) === "ESRCH") return true;
        throw error;
      }
    },
    { timeoutMs: CLOSE_TIMEOUT_MS, intervalMs: 25 },
  );
}

/** 한 시험이 만든 두 디렉터리와 직접 실행한 Node 자식의 수명을 함께 관리한다. */
export class OwnedTestResources {
  readonly base: string;
  readonly vaultRoot: string;
  private readonly children = new Map<ChildProcess, OwnedChild>();
  private readonly childErrors: Error[] = [];
  private closing = false;
  private cleanupAttempt: Promise<void> | undefined;

  constructor(
    private readonly clearInheritedHeartbeat = false,
    private readonly runCase: RunCase = openRunCaseSync(inject("addeOwnedRun")),
  ) {
    this.base = join(runCase.root, "base");
    this.vaultRoot = join(runCase.root, "vault");
    try {
      runCase.createBaseAndVault();
    } catch (error) {
      try {
        runCase.removeAfterClose();
      } catch (cleanupError) {
        console.warn(`생성 중이던 시험 경로 ${runCase.root}를 정리하지 못했습니다.`, cleanupError);
      }
      throw error;
    }
  }

  spawnNode(args: readonly string[]) {
    return this.spawn(args);
  }

  /** POSIX 전용 그룹을 만들고, 이 시험이 복사한 가짜 엔진으로 데몬을 실행한다. */
  spawnDaemon(
    args: readonly string[],
    fakeEngineBin: string,
    sessionLoadLog?: string,
    launch = startNode,
  ) {
    if (process.platform === "win32")
      throw new Error("시험 데몬에 POSIX 프로세스 그룹이 필요합니다.");
    return this.spawn(args, fakeEngineBin, sessionLoadLog, launch);
  }

  private spawn(
    args: readonly string[],
    fakeEngineBin?: string,
    sessionLoadLog?: string,
    launch = startNode,
  ) {
    if (this.closing) throw new Error("정리를 시작한 시험에서는 자식을 실행할 수 없습니다.");
    const env: NodeJS.ProcessEnv = { ...process.env, ADDE_HOME: this.base };
    if (this.clearInheritedHeartbeat) delete env.ADDE_HEARTBEAT_INTERVAL_MS;
    if (fakeEngineBin !== undefined) {
      // 이 시험이 소유한 경로 밖으로 더블의 덤프 파일이 쓰이는 것을 막는다.
      for (const name of Object.keys(env)) {
        if (name.startsWith("FAKE_ACP_")) delete env[name];
      }
      env.ADDE_ACP_BIN = fakeEngineBin;
      if (sessionLoadLog !== undefined) {
        const name = basename(sessionLoadLog);
        if (
          !name.endsWith(".jsonl") ||
          sessionLoadLog !== join(this.base, name) ||
          fs.lstatSync(sessionLoadLog, { throwIfNoEntry: false }) !== undefined
        ) {
          throw new Error("세션 로드 기록에는 이번 시험의 base에 있는 새 JSONL 경로가 필요합니다.");
        }
        env.FAKE_ACP_SESSION_LOAD_LOG = sessionLoadLog;
      }
    }
    const bind = this.runCase.reserve(fakeEngineBin === undefined ? "node" : "daemon-group");
    const recovery =
      fakeEngineBin !== undefined && launch === startNode
        ? registerTestDaemon(args, this.base, fakeEngineBin, this.runCase.descriptor)
        : undefined;
    let child: ReturnType<typeof startNode>;
    try {
      child = launch(recovery?.args ?? args, {
        env: recovery ? { ...env, ...recovery.env } : env,
        detached: fakeEngineBin !== undefined,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      recovery?.close();
      throw error;
    }
    const state: OwnedChild = {
      needsStop: true,
      ...(recovery && { closeRecovery: recovery.close }),
      ...(fakeEngineBin !== undefined && { group: { pid: child.pid } }),
      closed: observeChildClose(
        child,
        (error) => {
          if (child.pid === undefined) recovery?.close();
          this.childErrors.push(error);
        },
        () => {
          state.needsStop = false;
          // 데몬이 먼저 닫힌 경우에도 엔진이 속한 그룹의 소유 근거를 보존한다.
          if (!state.group) this.children.delete(child);
        },
      ),
    };
    this.children.set(child, state);
    bind();
    return child;
  }

  cleanup(): Promise<void> {
    this.closing = true;
    this.cleanupAttempt ??= this.release();
    return this.cleanupAttempt;
  }

  private async release(): Promise<void> {
    try {
      const results = await Promise.allSettled(
        Array.from(this.children, async ([child, state]) => {
          const groupId = state.group ? checkedGroupId(state.group.pid) : undefined;
          if (state.needsStop && child.exitCode === null && child.signalCode === null) {
            state.needsStop = false;
            await closeChild(child, groupId === undefined ? TERM_GRACE_MS : DAEMON_TERM_GRACE_MS);
          }
          // closeChild는 강제 종료 신호를 보낸 시점에도 돌아올 수 있다. 파이프까지 닫혀야 삭제한다.
          await withTimeout(
            state.closed,
            CLOSE_TIMEOUT_MS,
            () => new Error(`자식 ${child.pid}의 close 대기 시간 초과`),
          );
          if (groupId !== undefined) {
            await waitForGroupExit(groupId);
            state.closeRecovery?.();
            this.children.delete(child);
          }
        }),
      );
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          `자식 종료를 확인하지 못해 시험 디렉터리를 보존했습니다: ${this.runCase.root}`,
        );
      }
      this.runCase.removeAfterClose();
    } catch (error) {
      this.cleanupAttempt = undefined;
      throw error;
    }
    if (this.childErrors.length > 0) {
      throw new AggregateError(this.childErrors, "시험 자식 프로세스에서 오류가 발생했습니다.");
    }
  }
}

/** 사례 종료 훅을 먼저 등록해 가짜 엔진을 준비하는 도중의 실패도 회수한다. */
export function setupOwnedDaemonTest(
  onTestFinished: TestContext["onTestFinished"],
  cli: string,
  { clearInheritedHeartbeat = false } = {},
) {
  let finish: (() => void | Promise<void>) | undefined;
  onTestFinished(() => finish?.(), 15_000);
  const runCase = openRunCaseSync(inject("addeOwnedRun"));
  finish = () => runCase.removeAfterClose();
  const resources = new OwnedTestResources(clearInheritedHeartbeat, runCase);
  finish = async () => {
    await resources.cleanup();
    strictEqual(fs.existsSync(resources.base), false, resources.base);
    strictEqual(fs.existsSync(resources.vaultRoot), false, resources.vaultRoot);
  };

  const fakeEngineBin = join(resources.base, "fake-acp-agent.mjs");
  fs.copyFileSync(
    new URL("../fixtures/fake-acp-agent.mjs", import.meta.url),
    fakeEngineBin,
    fs.constants.COPYFILE_EXCL,
  );
  fs.chmodSync(fakeEngineBin, 0o700);
  return {
    base: resources.base,
    vaultRoot: resources.vaultRoot,
    spawnStatus(proj: string, format: "json" | "text" = "json") {
      const args = [cli, "status", proj];
      if (format === "json") args.push("--json");
      return resources.spawnNode(args);
    },
    spawnDaemon(proj: string, sessionLoadLog?: string, launch?: typeof startNode) {
      return resources.spawnDaemon([cli, "__daemon", proj], fakeEngineBin, sessionLoadLog, launch);
    },
  };
}
