import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync } from "node:fs";
import { afterEach, expect, it, vi, type TestContext } from "vitest";
import type { EngineSession } from "../../src/engines/types.js";
import { ownAcpDriverTest } from "./owned-acp-driver.js";
import { openRunCaseSync } from "./run-ownership.js";

vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
vi.mock("node:fs", async (load) => ({
  ...(await load<typeof import("node:fs")>()),
  copyFileSync: vi.fn(),
  chmodSync: vi.fn(),
}));
vi.mock("./run-ownership.js", () => ({ openRunCaseSync: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function testCase(root: string) {
  const ticket = {
    root,
    reserve: vi.fn(() => vi.fn()),
    removeAfterClose: vi.fn(),
    createBaseAndVault: vi.fn(),
  };
  vi.mocked(openRunCaseSync).mockReturnValueOnce(ticket);
  const hook = vi.fn<TestContext["onTestFinished"]>();
  return { ticket, hook };
}

async function driverWithChild(child: EventEmitter, close: EngineSession["close"]) {
  const { spawnEngine } = await import("../../src/engines/acp/spawn.js");
  vi.mocked(spawn).mockReturnValueOnce(child as ChildProcess);
  return {
    async open() {
      spawnEngine(process.env.ADDE_ACP_BIN!, []);
      return {
        engineRef: "s",
        close,
        send: vi.fn(),
        respondPermission: vi.fn(),
        onExit: vi.fn(),
        isAlive: vi.fn(),
      } satisfies EngineSession;
    },
  };
}

it("세션 종료 요청을 공유하고 exit 뒤 파이프가 닫혀야 이번 사례만 회수한다", async (ctx) => {
  const { ticket, hook } = testCase("/model/first");
  const first = ownAcpDriverTest(hook);
  const other = testCase("/model/second");
  ownAcpDriverTest(other.hook);
  vi.stubEnv("FAKE_ACP_SESSION_LOAD_LOG", "/model/foreign/load");
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    exitCode: null,
    signalCode: null as NodeJS.Signals | null,
  });
  const close = vi.fn(async () => {
    child.signalCode = "SIGTERM";
    child.emit("exit", null, "SIGTERM");
  });
  const driver = await driverWithChild(child, close);
  first.env.FAKE_ACP_ARGV_DUMP = first.root + "/argv.json";
  const handle = await first.open(driver, {
    cwd: first.root,
    policy: { perm_tier: "acp", allowlist: [], denylist: [], hard_deny: [] },
  });
  const options = vi.mocked(spawn).mock.calls[0]?.[2];
  expect(options?.env?.FAKE_ACP_ARGV_DUMP).toBe(first.env.FAKE_ACP_ARGV_DUMP);
  expect(options?.env?.FAKE_ACP_SESSION_LOAD_LOG).toBeUndefined();
  expect(process.env.FAKE_ACP_SESSION_LOAD_LOG).toBe("/model/foreign/load");
  await handle.close();
  const finishing = hook.mock.calls[0]![0](ctx);
  expect(ticket.removeAfterClose).not.toHaveBeenCalled();
  child.emit("close", null, "SIGTERM");
  await finishing;
  expect(close).toHaveBeenCalledOnce();
  expect(ticket.reserve).toHaveBeenCalledExactlyOnceWith("node");
  expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  expect(other.ticket.removeAfterClose).not.toHaveBeenCalled();
  await other.hook.mock.calls[0]![0](ctx);
});

it("실행 파일 준비가 실패하면 원 오류와 환경을 보존하고 훅이 자기 폴더를 회수한다", async (ctx) => {
  const { ticket, hook } = testCase("/model/partial");
  vi.stubEnv("ADDE_ACP_BIN", "/model/original");
  const failure = new Error("실행 권한 준비 실패");
  vi.mocked(chmodSync).mockImplementationOnce(() => {
    throw failure;
  });
  await expect(async () => ownAcpDriverTest(hook)).rejects.toBe(failure);
  expect(copyFileSync).toHaveBeenCalledOnce();
  expect(process.env.ADDE_ACP_BIN).toBe("/model/original");
  await hook.mock.calls[0]![0](ctx);
  expect(ticket.reserve).not.toHaveBeenCalled();
  expect(ticket.removeAfterClose).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

it("세션 종료가 거절되고 exit 뒤 close가 오지 않으면 두 원인을 남기고 폴더를 보존한다", async (ctx) => {
  vi.useFakeTimers();
  const { ticket, hook } = testCase("/model/hold");
  const owned = ownAcpDriverTest(hook);
  const child = Object.assign(new EventEmitter(), {
    pid: 43,
    exitCode: 1,
    signalCode: null,
    kill: vi.fn(),
  });
  const original = new Error("세션 종료 실패");
  const driver = await driverWithChild(child, vi.fn().mockRejectedValue(original));
  await owned.open(driver, {
    cwd: owned.root,
    policy: { perm_tier: "acp", allowlist: [], denylist: [], hard_deny: [] },
  });
  const failed = expect(hook.mock.calls[0]![0](ctx)).rejects.toMatchObject({
    errors: [original, expect.objectContaining({ message: expect.stringContaining("close") })],
  });
  await vi.advanceTimersByTimeAsync(2_000);
  await failed;
  expect(child.kill).not.toHaveBeenCalled();
  expect(ticket.removeAfterClose).not.toHaveBeenCalled();
});
