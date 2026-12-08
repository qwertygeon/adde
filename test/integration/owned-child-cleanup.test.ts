import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { openRunCase, openRunCaseSync } from "../helpers/run-ownership.js";
import * as lifecycle from "../../src/engines/acp/lifecycle.js";
import { appendEvent } from "../../src/record/events.js";
import {
  OwnedTestResources,
  setupOwnedDaemonTest,
  spawnOwnedTestNode,
  waitForTestChildReady,
} from "../helpers/owned-test-resources.js";
import { writeMinimalProjectConf } from "../helpers/v2-fixtures.js";
import { waitFor } from "../helpers/wait.js";

class SyntheticChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    this.killed = true;
    return true;
  });

  exit(code: number | null, signal: NodeJS.Signals | null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  close() {
    this.emit("close", this.exitCode, this.signalCode);
  }
}

describe("합성 대역으로 확인하는 시험 자원 정리", () => {
  const root = "/synthetic/owned-case";
  const registerCase = openRunCaseSync;
  const launcher: {
    spawn(
      ...args: Parameters<typeof childProcess.spawn>
    ): EventEmitter & Pick<ChildProcess, "exitCode" | "signalCode" | "kill">;
  } = childProcess;

  function syntheticRunCase(path: string) {
    const folders = new Set<string>();
    const bind = vi.fn();
    return {
      root: path,
      folders,
      bind,
      createBaseAndVault: vi.fn(() => {
        for (const name of ["base", "vault"]) {
          const folder = join(path, name);
          fs.mkdirSync(folder);
          folders.add(folder);
        }
      }),
      reserve: vi.fn((_kind: "node" | "daemon-group") => bind),
      removeAfterClose: vi.fn(() => folders.clear()),
    };
  }

  let ticket: ReturnType<typeof syntheticRunCase>;

  beforeEach(async () => {
    vi.useFakeTimers();
    ticket = syntheticRunCase(root);
    vi.spyOn(await import("../helpers/run-ownership.js"), "openRunCaseSync").mockReturnValue(
      ticket,
    );
    vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
      throw new Error("합성 사례가 직접 임시 폴더를 만들려고 했습니다.");
    });
    vi.spyOn(fs, "mkdirSync").mockImplementation(() => undefined);
    vi.spyOn(fs, "rmSync").mockImplementation(() => {
      throw new Error("합성 사례가 실행별 등록을 거치지 않고 폴더를 지우려고 했습니다.");
    });
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("합성 그룹 조회를 준비해야 합니다.");
    });
    vi.spyOn(launcher, "spawn").mockImplementation(() => {
      throw new Error("합성 자식을 준비해야 합니다.");
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function spawnSynthetic(resources: OwnedTestResources) {
    const child = new SyntheticChild();
    vi.mocked(launcher.spawn).mockReturnValueOnce(child);
    resources.spawnNode(["synthetic.js"]);
    return child;
  }

  function spawnDirectNode(pid?: number) {
    const model = Object.assign(new SyntheticChild(), { pid, stdout: new EventEmitter() });
    const registerHook = vi.fn<Parameters<typeof spawnOwnedTestNode>[0]>();
    vi.mocked(launcher.spawn).mockImplementationOnce(() => {
      expect(registerHook).toHaveBeenCalledOnce();
      return model;
    });
    const child = spawnOwnedTestNode(registerHook, ["-e", "0"]);
    const [finish, timeout] = registerHook.mock.calls[0]!;
    return { model, child, finish, timeout };
  }

  it("직접 Node는 원 인자로 기동하고 청크 경계를 넘은 READY가 완성돼야 준비된다", async (ctx) => {
    const { model, child, finish } = spawnDirectNode(41_030);
    expect(launcher.spawn).toHaveBeenCalledExactlyOnceWith(process.execPath, ["-e", "0"]);
    expect(model.listenerCount("close")).toBe(1);
    const ready = vi.fn();
    const waiting = waitForTestChildReady(child).then(ready);
    model.stdout.emit("data", Buffer.from("noise RE"));
    model.stdout.emit("data", Buffer.from("AD"));
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    model.stdout.emit("data", Buffer.from("Y\n"));
    await waiting;
    expect(ready).toHaveBeenCalledOnce();
    expect(model.stdout.listenerCount("data")).toBe(0);
    model.exit(0, null);
    model.close();
    await finish(ctx);
    expect(model.kill).not.toHaveBeenCalled();
    expect(fs.mkdtempSync).not.toHaveBeenCalled();
  });

  it("준비 전 exit를 즉시 알리고 파이프가 닫힐 때까지 회수를 기다린다", async (ctx) => {
    const { model, child, finish } = spawnDirectNode(41_031);
    const waiting = expect(waitForTestChildReady(child)).rejects.toThrow("READY");
    model.exit(1, null);
    await waiting;
    expect(model.stdout.listenerCount("data")).toBe(0);
    const done = vi.fn();
    const cleaned = Promise.resolve(finish(ctx)).then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    model.close();
    await cleaned;
    expect(model.kill).not.toHaveBeenCalled();
  });

  it("준비 전 spawn 오류는 원 객체를 전하고 PID 없는 자식에는 신호를 보내지 않는다", async (ctx) => {
    const { model, child, finish } = spawnDirectNode();
    const failure = new Error("spawn 실패");
    const waiting = expect(waitForTestChildReady(child)).rejects.toBe(failure);
    model.emit("error", failure);
    await waiting;
    const cleaned = expect(finish(ctx)).rejects.toBe(failure);
    model.close();
    await cleaned;
    expect(model.kill).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("READY 전에 exit 없이 close가 와도 대기를 끝내고 닫힌 핸들에는 신호를 보내지 않는다", async (ctx) => {
    const { model, child, finish } = spawnDirectNode(41_034);
    const waiting = expect(waitForTestChildReady(child)).rejects.toThrow("READY");
    model.close();
    await waiting;
    await finish(ctx);
    expect(model.kill).not.toHaveBeenCalled();
    expect(model.stdout.listenerCount("data")).toBe(0);
  });

  it("종료 함수가 실패해도 해당 핸들에만 KILL을 한 번 보내고 close를 확인한다", async (ctx) => {
    const { model, child, finish, timeout } = spawnDirectNode(41_032);
    const other = spawnDirectNode(41_033);
    const failure = new Error("시험 대상 종료 함수 실패");
    const stop = vi.spyOn(lifecycle, "closeChild").mockImplementationOnce(async (handle) => {
      handle.kill("SIGTERM");
      throw failure;
    });
    await expect(lifecycle.closeChild(child, 5_000)).rejects.toBe(failure);
    const done = vi.fn();
    const first = Promise.resolve(finish(ctx)).then(done);
    const second = finish(ctx);
    expect(timeout).toBe(2_000);
    expect(model.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(other.model.kill).not.toHaveBeenCalled();
    model.exit(null, "SIGKILL");
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    model.close();
    await Promise.all([first, second]);
    await finish(ctx);
    expect(model.kill).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    other.model.exit(0, null);
    other.model.close();
    await other.finish(ctx);
    expect(other.model.kill).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  function spawnSyntheticDaemon(
    resources: OwnedTestResources,
    pid: number | undefined,
    sessionLoadLog?: string,
  ) {
    const child = Object.assign(new SyntheticChild(), { pid });
    vi.mocked(launcher.spawn).mockReturnValueOnce(child);
    resources.spawnDaemon(
      ["daemon.js"],
      join(resources.base, "fake-acp-agent.mjs"),
      sessionLoadLog,
    );
    return child;
  }

  it("데몬 close와 소유 그룹의 ESRCH를 모두 확인한 뒤 두 경로를 한 번 회수한다", async () => {
    const resources = new OwnedTestResources();
    vi.stubEnv("FAKE_ACP_ARGV_DUMP", "/synthetic/other-owner/args");
    vi.stubEnv("FAKE_ACP_SESSION_LOAD_LOG", "/synthetic/other-owner/load.jsonl");
    const pid = 41_021;
    const child = spawnSyntheticDaemon(resources, pid);
    expect(openRunCaseSync).toHaveBeenCalledExactlyOnceWith(inject("addeOwnedRun"));
    expect(ticket.reserve).toHaveBeenCalledExactlyOnceWith("daemon-group");
    expect(ticket.bind).toHaveBeenCalledOnce();
    const options = vi.mocked(launcher.spawn).mock.calls[0]?.[2];
    expect(options).toMatchObject({
      detached: true,
      env: { ADDE_HOME: resources.base, ADDE_ACP_BIN: join(resources.base, "fake-acp-agent.mjs") },
    });
    expect(options?.env).not.toHaveProperty("FAKE_ACP_ARGV_DUMP");
    expect(options?.env).not.toHaveProperty("FAKE_ACP_SESSION_LOAD_LOG");
    const probe = vi.mocked(process.kill).mockReturnValue(true);

    const attempt = resources.cleanup();
    expect(resources.cleanup()).toBe(attempt);
    child.exit(0, null);
    await vi.advanceTimersByTimeAsync(100);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    child.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(probe).toHaveBeenCalledWith(-pid, 0);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    probe.mockImplementation(() => {
      throw Object.assign(new Error("그룹 종료"), { code: "ESRCH" });
    });
    await vi.runAllTimersAsync();
    await attempt;
    const probeCount = probe.mock.calls.length;
    await resources.cleanup();
    expect(probe).toHaveBeenCalledTimes(probeCount);
    expect(probe.mock.calls.every(([target, signal]) => target === -pid && signal === 0)).toBe(
      true,
    );
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  });

  it("가짜 엔진에는 해당 사례가 요청한 세션 로드 기록 경로만 전달한다", () => {
    const resources = new OwnedTestResources();
    const loadLog = join(resources.base, "session-load-happy.jsonl");
    vi.stubEnv("FAKE_ACP_SESSION_LOAD_LOG", "/synthetic/other-owner/load.jsonl");
    vi.stubEnv("FAKE_ACP_PERM_OUTCOME_DUMP", "/synthetic/other-owner/permissions");
    vi.spyOn(fs, "lstatSync").mockReturnValue(undefined);
    spawnSyntheticDaemon(resources, 41_023, loadLog);
    const env = vi.mocked(launcher.spawn).mock.calls[0]?.[2]?.env ?? {};
    const fakeSettings = Object.entries(env).filter(([name]) => name.startsWith("FAKE_ACP_"));
    expect(fakeSettings).toEqual([["FAKE_ACP_SESSION_LOAD_LOG", loadLog]]);
  });

  it("사례 밖의 경로나 이미 점유된 로그 경로면 데몬을 기동하기 전에 실패한다", () => {
    const resources = new OwnedTestResources();
    const fakeEngine = join(resources.base, "fake-acp-agent.mjs");
    const occupied = fs.statSync(fileURLToPath(import.meta.url));
    const lookup = vi.spyOn(fs, "lstatSync").mockReturnValue(occupied);
    expect(() =>
      resources.spawnDaemon(["daemon.js"], fakeEngine, join(resources.vaultRoot, "load.jsonl")),
    ).toThrow("새 JSONL 경로");
    expect(lookup).not.toHaveBeenCalled();
    expect(() =>
      resources.spawnDaemon(["daemon.js"], fakeEngine, join(resources.base, "load.jsonl")),
    ).toThrow("새 JSONL 경로");
    expect(launcher.spawn).not.toHaveBeenCalled();
  });

  it("실행 등록이 없으면 데몬 사례 폴더를 만들기 전에 실패한다", () => {
    vi.mocked(openRunCaseSync).mockImplementationOnce(() => registerCase(undefined));
    expect(() => new OwnedTestResources()).toThrow("실행이 등록되지 않았습니다");
    expect(fs.mkdtempSync).not.toHaveBeenCalled();
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  it("폴더 준비 오류를 보존하고 첫 회수 실패 뒤 같은 사례의 훅에서 재시도한다", async (ctx) => {
    const onFinished = vi.fn<Parameters<typeof setupOwnedDaemonTest>[0]>();
    const failure = new Error("vault 생성 실패");
    const cleanupError = new Error("사례 폴더 회수 실패");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    ticket.createBaseAndVault.mockImplementationOnce(() => {
      expect(onFinished).toHaveBeenCalledOnce();
      throw failure;
    });
    ticket.removeAfterClose.mockImplementationOnce(() => {
      throw cleanupError;
    });
    const copy = vi.spyOn(fs, "copyFileSync").mockImplementation(() => {});
    await expect(async () => setupOwnedDaemonTest(onFinished, "cli.js")).rejects.toBe(failure);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(root), cleanupError);
    const [finish] = onFinished.mock.calls[0]!;
    await finish(ctx);
    expect(ticket.removeAfterClose).toHaveBeenCalledTimes(2);
    expect(copy).not.toHaveBeenCalled();
    expect(launcher.spawn).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
  });

  it("가짜 엔진의 복사가 실패해도 미리 등록한 종료 훅이 두 경로를 회수한다", async (ctx) => {
    const onFinished = vi.fn<Parameters<typeof setupOwnedDaemonTest>[0]>();
    const failure = new Error("가짜 엔진 복사 실패");
    vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
      expect(onFinished).toHaveBeenCalledOnce();
      throw failure;
    });
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    expect(() => setupOwnedDaemonTest(onFinished, "cli.js")).toThrow(failure);
    expect(openRunCaseSync).toHaveBeenCalledExactlyOnceWith(inject("addeOwnedRun"));
    expect(ticket.createBaseAndVault).toHaveBeenCalledOnce();
    const [finish] = onFinished.mock.calls[0]!;
    await finish(ctx);
    await finish(ctx);
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
    expect(ticket.reserve).not.toHaveBeenCalled();
    expect(fs.mkdtempSync).not.toHaveBeenCalled();
    expect(fs.rmSync).not.toHaveBeenCalled();
    expect(launcher.spawn).not.toHaveBeenCalled();
  });

  it.each(["EPERM", "기한까지 생존"])(
    "%s이면 닫힌 데몬의 그룹을 보존하고 다음 정리에서 재조회한다",
    async (outcome) => {
      const resources = new OwnedTestResources();
      const pid = 41_022;
      const child = spawnSyntheticDaemon(resources, pid);
      child.exit(0, null);
      child.close();
      const probe = vi.mocked(process.kill).mockImplementation(() => {
        if (outcome === "EPERM") throw Object.assign(new Error("조회 불가"), { code: "EPERM" });
        return true;
      });
      const failed = expect(resources.cleanup()).rejects.toThrow(root);
      await vi.runAllTimersAsync();
      await failed;
      expect(ticket.removeAfterClose).not.toHaveBeenCalled();
      probe.mockImplementation(() => {
        throw Object.assign(new Error("그룹 종료"), { code: "ESRCH" });
      });
      await resources.cleanup();
      expect(child.kill).not.toHaveBeenCalled();
      expect(probe.mock.calls.every(([target, signal]) => target === -pid && signal === 0)).toBe(
        true,
      );
      expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, 1])(
    "그룹 ID %s는 조회할 수 없어 반복 정리에도 경로를 보존한다",
    async (pid) => {
      const resources = new OwnedTestResources();
      const child = spawnSyntheticDaemon(resources, pid);
      child.exit(0, null);
      child.close();
      await expect(resources.cleanup()).rejects.toThrow(root);
      await expect(resources.cleanup()).rejects.toThrow(root);
      expect(process.kill).not.toHaveBeenCalled();
      expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    },
  );

  it("본문 오류 뒤 TERM을 보내고, exit 이후에도 close가 와야 두 경로를 회수한다", async () => {
    const resources = new OwnedTestResources();
    const child = spawnSynthetic(resources);
    expect(ticket.reserve).toHaveBeenCalledExactlyOnceWith("node");
    expect(ticket.bind).toHaveBeenCalledOnce();
    expect([...ticket.folders]).toEqual([resources.base, resources.vaultRoot]);
    const failure = new Error("본문 실패");
    const body = async () => {
      try {
        throw failure;
      } finally {
        await resources.cleanup();
      }
    };
    const originalFailure = expect(body()).rejects.toBe(failure);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(child.killed).toBe(true);
    child.exit(0, null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    child.close();
    await originalFailure;
    expect(fs.mkdirSync).toHaveBeenCalledWith(join(root, "base"));
    expect(fs.mkdirSync).toHaveBeenCalledWith(join(root, "vault"));
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  });

  it("이미 닫힌 자식과 신호로 exit한 자식에 재신호하지 않고 동시·반복 정리를 공유한다", async () => {
    const resources = new OwnedTestResources();
    const finished = spawnSynthetic(resources);
    const draining = spawnSynthetic(resources);
    finished.exit(0, null);
    finished.close();
    draining.exit(null, "SIGINT");
    const first = resources.cleanup();
    expect(resources.cleanup()).toBe(first);
    expect(() => resources.spawnNode(["late.js"])).toThrow();
    expect(childProcess.spawn).toHaveBeenCalledTimes(2);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    draining.close();
    await first;
    await resources.cleanup();
    expect(finished.kill).not.toHaveBeenCalled();
    expect(draining.kill).not.toHaveBeenCalled();
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  });

  it("TERM을 무시해 KILL을 보낸 뒤에도 종료를 확인할 수 없으면 루트를 보존하고 재시도를 허용한다", async () => {
    const resources = new OwnedTestResources();
    const child = spawnSynthetic(resources);
    const unconfirmed = expect(resources.cleanup()).rejects.toThrow(root);
    await vi.runAllTimersAsync();
    await unconfirmed;
    const stillUnconfirmed = expect(resources.cleanup()).rejects.toThrow(root);
    await vi.runAllTimersAsync();
    await stillUnconfirmed;
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    child.exit(null, "SIGKILL");
    child.close();
    await resources.cleanup();
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  });

  it("spawn 오류도 close까지 기다려 경로를 회수하고 원래 오류를 돌려준다", async () => {
    const resources = new OwnedTestResources();
    const child = spawnSynthetic(resources);
    const failure = new Error("spawn 실패");
    child.emit("error", failure);
    expect(ticket.removeAfterClose).not.toHaveBeenCalled();
    child.close();
    await expect(resources.cleanup()).rejects.toMatchObject({ errors: [failure] });
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  });

  it("한 소유자의 정리가 다른 소유자의 자식과 경로에 닿지 않는다", async () => {
    const first = new OwnedTestResources();
    const firstChild = spawnSynthetic(first);
    const otherRoot = "/synthetic/another-case";
    const otherTicket = syntheticRunCase(otherRoot);
    vi.mocked(openRunCaseSync).mockReturnValueOnce(otherTicket);
    const other = new OwnedTestResources();
    const otherChild = spawnSynthetic(other);
    const cleanup = first.cleanup();
    firstChild.exit(0, null);
    firstChild.close();
    await cleanup;
    expect(otherChild.kill).not.toHaveBeenCalled();
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
    expect(otherTicket.removeAfterClose).not.toHaveBeenCalled();
    expect([...otherTicket.folders]).toEqual([other.base, other.vaultRoot]);
    otherChild.exit(0, null);
    otherChild.close();
    await other.cleanup();
    expect(otherTicket.removeAfterClose).toHaveBeenCalledOnce();
    expect(otherTicket.folders.size).toBe(0);
  });

  it("두 번째 경로의 생성이 실패하면 먼저 만든 임시 트리를 회수한다", () => {
    const failure = new Error("vault 생성 실패");
    vi.mocked(fs.mkdirSync)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw failure;
      });
    expect(() => new OwnedTestResources()).toThrow(failure);
    expect(fs.mkdirSync).toHaveBeenNthCalledWith(2, join(root, "vault"));
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
    expect(ticket.folders.size).toBe(0);
    expect(launcher.spawn).not.toHaveBeenCalled();
  });

  it("생성과 정리가 모두 실패하면 생성 오류를 그대로 던지고 정리 오류와 경로를 경고한다", async () => {
    const creationError = new Error("vault 생성 실패");
    const cleanupError = new Error("임시 트리 삭제 실패");
    vi.mocked(fs.mkdirSync)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw creationError;
      });
    ticket.removeAfterClose.mockImplementationOnce(() => {
      throw cleanupError;
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(async () => new OwnedTestResources()).rejects.toBe(creationError);
    expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(root), cleanupError);
    expect([...ticket.folders]).toEqual([join(root, "base")]);
  });
});

function rootsExist(resources: OwnedTestResources): boolean[] {
  return [fs.existsSync(resources.base), fs.existsSync(resources.vaultRoot)];
}

describe("실제 직접 자식과 시험 디렉터리 회수", () => {
  const cli = fileURLToPath(new URL("../../dist/cli/adde.js", import.meta.url));
  const distAvailable = fs.existsSync(cli);
  if (!distAvailable) {
    process.stderr.write(
      "[owned-child-cleanup] 빌드된 CLI가 없어 logs -f 시험 1건을 건너뜁니다. `pnpm build` 후 재실행하세요.\n",
    );
  }

  it.skipIf(!distAvailable)(
    "logs -f의 첫 출력을 읽은 뒤 본문이 실패해도 자식이 닫힌 다음 두 경로를 지운다",
    async () => {
      const resources = new OwnedTestResources();
      const failure = new Error("첫 출력 뒤 본문 실패");
      let atClose: boolean[] | undefined;
      const body = async () => {
        try {
          const proj = "owned-logs";
          const sid = "session-1";
          writeMinimalProjectConf(resources.base, proj, { vault: resources.vaultRoot });
          await appendEvent(
            { base: resources.base, vaultRoot: resources.vaultRoot, proj, sid },
            {
              v: 1,
              sid,
              turn: 1,
              seq: 1,
              ts: "2026-01-01T00:00:00.000Z",
              t: "note",
              kind: "info",
              message: "cleanup-ready",
            },
          );
          const child = resources.spawnNode([cli, "logs", proj, sid, "-f"]);
          child.once("close", () => {
            atClose = rootsExist(resources);
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString("utf8");
          });
          await waitFor(() => output.includes("cleanup-ready"), { timeoutMs: 5_000 });
          throw failure;
        } finally {
          await resources.cleanup();
        }
      };
      await expect(body()).rejects.toBe(failure);
      expect(atClose).toEqual([true, true]);
      expect(rootsExist(resources)).toEqual([false, false]);
      expect(fs.existsSync(dirname(resources.base))).toBe(false);
    },
  );

  it("준비 신호를 낸 Node 자식이 TERM을 무시하면 KILL로 닫힌 뒤 루트를 회수한다", async () => {
    const resources = new OwnedTestResources(false, await openRunCase(inject("addeOwnedRun")));
    let output = "";
    let closedWith: NodeJS.Signals | null = null;
    let atClose: boolean[] | undefined;
    try {
      const child = resources.spawnNode([
        "-e",
        [
          'process.on("SIGTERM", () => process.stdout.write("TERM\\n"))',
          'process.stdout.write("READY\\n")',
          "setInterval(() => {}, 1000)",
        ].join(";"),
      ]);
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.once("close", (_code, signal) => {
        closedWith = signal;
        atClose = rootsExist(resources);
      });
      await waitFor(() => output.includes("READY\n"), { timeoutMs: 5_000 });
    } finally {
      await resources.cleanup();
    }
    expect(output).toContain("TERM\n");
    expect(closedWith).toBe("SIGKILL");
    expect(atClose).toEqual([true, true]);
    expect(rootsExist(resources)).toEqual([false, false]);
  });
});
