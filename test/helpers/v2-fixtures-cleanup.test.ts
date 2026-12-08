import { setImmediate } from "node:timers/promises";
import { assert, expect, it, vi } from "vitest";
import { clearDaemonMarker } from "../../src/core/control-queue.js";
import { createSessionManager } from "../../src/core/session-manager.js";
import { makeManualScheduler } from "./manual-scheduler.js";
import {
  __drainLiveSessionManagers as drain,
  __registerSessionManagerForCleanup as register,
  bindSessionManager,
  makeSessionManagerDeps,
} from "./v2-fixtures.js";

vi.mock(import("../../src/core/control-queue.js"), async (original) => ({
  ...(await original()),
  clearDaemonMarker: vi.fn(async () => {}),
}));

function pauseShutdown() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

it("중복 등록한 관리자의 원 오류를 다른 종료 뒤에 전하고 새 등록은 다음 드레인에서 처리한다", async () => {
  const cause = new Error("첫 관리자 종료 실패");
  const failed = {
    shutdown: vi.fn(async () => {
      throw cause;
    }),
  };
  const wait = pauseShutdown();
  const slow = { shutdown: vi.fn(() => wait.pending) };
  const late = { shutdown: vi.fn(async () => {}) };
  register(failed);
  register(failed);
  register(slow);

  const finished = vi.fn((reason: unknown) => reason);
  const result = drain().then(finished, finished);
  try {
    register(late);
    await setImmediate();
    expect(failed.shutdown).toHaveBeenCalledTimes(1);
    expect(slow.shutdown).toHaveBeenCalledTimes(1);
    expect(late.shutdown).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
  } finally {
    wait.release();
  }
  expect(await result).toBe(cause);
  expect(late.shutdown).not.toHaveBeenCalled();
  await expect(drain()).resolves.toBeUndefined();
  expect(late.shutdown).toHaveBeenCalledTimes(1);
  await expect(drain()).resolves.toBeUndefined();
  expect(late.shutdown).toHaveBeenCalledTimes(1);
  expect(failed.shutdown).toHaveBeenCalledTimes(1);
  expect(slow.shutdown).toHaveBeenCalledTimes(1);
});

it("동기 예외 뒤의 관리자도 종료하고 먼저 등록된 비동기 실패의 원인을 첫 자리에 보존한다", async () => {
  const first = new Error("늦게 거절된 관리자");
  const second = new Error("동기 예외를 던진 관리자");
  const wait = pauseShutdown();
  register({
    async shutdown() {
      await wait.pending;
      throw first;
    },
  });
  register({
    shutdown() {
      throw second;
    },
  });
  const healthy = { shutdown: vi.fn(async () => {}) };
  register(healthy);

  const finished = vi.fn((reason: unknown) => reason);
  const result = drain().then(finished, finished);
  try {
    await setImmediate();
    expect(healthy.shutdown).toHaveBeenCalledTimes(1);
    expect(finished).not.toHaveBeenCalled();
  } finally {
    wait.release();
  }
  const error = await result;
  assert.instanceOf(error, AggregateError);
  expect(error.errors).toHaveLength(2);
  expect(error.errors[0]).toBe(first);
  expect(error.errors[1]).toBe(second);
});

it("실제 관리자의 두 번째 타이머 해제 오류를 전하고 빈 드레인은 재시도하지 않는다", async () => {
  const cause = new Error("제어 타이머 해제 실패");
  const scheduler = makeManualScheduler();
  const clearInterval = vi
    .fn(scheduler.clearInterval)
    .mockImplementationOnce(scheduler.clearInterval)
    .mockImplementationOnce(() => {
      throw cause;
    });
  const deps = makeSessionManagerDeps(
    { base: "/synthetic/manager/base", vaultRoot: "/synthetic/manager/vault" },
    "cleanup",
    {},
    { scheduler: { ...scheduler, clearInterval } },
  );
  bindSessionManager(deps, createSessionManager(deps));
  expect(scheduler.registeredIntervals()).toEqual([60_000, 2_000]);
  await expect(drain()).rejects.toBe(cause);
  await expect(drain()).resolves.toBeUndefined();
  expect(clearInterval).toHaveBeenCalledTimes(2);
  expect(scheduler.registeredIntervals()).toEqual([2_000]);
  expect(clearDaemonMarker).not.toHaveBeenCalled();
});
