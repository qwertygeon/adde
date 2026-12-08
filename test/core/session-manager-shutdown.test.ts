import { expect, it, onTestFinished, vi } from "vitest";
import { clearDaemonMarker } from "../../src/core/control-queue.js";
import { createSessionManager } from "../../src/core/session-manager.js";
import { loadSession } from "../../src/core/session-store.js";
import { FAKE_CAPS_PRESETS, makeFakeEngineDriver } from "../helpers/fake-engine.js";
import { makeManualScheduler } from "../helpers/manual-scheduler.js";
import {
  bindSessionManager,
  cleanupV2TmpRoots,
  makeSessionManagerDeps,
  makeV2TmpRoots,
} from "../helpers/v2-fixtures.js";

vi.mock(import("../../src/core/control-queue.js"), async (original) => {
  const queue = await original();
  return { ...queue, clearDaemonMarker: vi.fn(queue.clearDaemonMarker) };
});

it("승계 노트 재시도의 저장이 끝난 뒤 데몬 마커를 해제한다", async () => {
  const roots = makeV2TmpRoots();
  onTestFinished(() => cleanupV2TmpRoots(roots));
  let entered!: () => void;
  let release!: () => void;
  const retryStarted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const resumeWrite = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scheduler = makeManualScheduler();
  const driver = makeFakeEngineDriver("acp", FAKE_CAPS_PRESETS.fullNative);
  const deps = makeSessionManagerDeps(
    roots,
    "demo",
    { acp: driver.descriptor },
    {
      scheduler,
      onStopApplied: vi
        .fn()
        .mockRejectedValueOnce(new Error("첫 노트 쓰기 실패"))
        .mockImplementationOnce(() => {
          entered();
          return resumeWrite;
        }),
    },
  );
  const manager = createSessionManager(deps);
  bindSessionManager(deps, manager);
  const { sid } = await manager.create({ engine: "acp" });
  const { next } = await manager.clear(sid);
  expect(manager.get(next)?.warnings.join(" ")).toContain("stop-note-failed");
  const tick = manager.absorbControl();
  await retryStarted;
  const shutdown = manager.shutdown();
  try {
    expect(scheduler.registeredIntervals()).toEqual([]);
    expect(clearDaemonMarker).not.toHaveBeenCalled();
    release();
    await shutdown;
    expect(clearDaemonMarker).toHaveBeenCalledTimes(1);
    expect((await loadSession(roots.base, "demo", next))?.warnings).toEqual([]);
  } finally {
    release();
    await Promise.all([tick, shutdown]);
  }
});
