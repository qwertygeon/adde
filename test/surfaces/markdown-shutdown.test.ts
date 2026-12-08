import { expect, it, vi } from "vitest";
import { createRouter } from "../../src/core/router.js";
import { createSessionManager } from "../../src/core/session-manager.js";
import { createMarkdownSurface } from "../../src/surfaces/markdown/index.js";
import { handleProjectNoteTriggers } from "../../src/surfaces/markdown/project-note.js";
import { makeManualScheduler } from "../helpers/manual-scheduler.js";
import { makeSessionManagerDeps } from "../helpers/v2-fixtures.js";

vi.mock(import("../../src/surfaces/markdown/project-note.js"), () => ({
  handleProjectNoteTriggers: vi.fn(async () => {}),
}));

it.each(["startup", "interval"])(
  "stop waits for a pending %s poll and leaves no timer",
  async (phase) => {
    vi.useFakeTimers();
    const roots = { base: "/synthetic/surface/base", vaultRoot: "/synthetic/surface/vault" };
    const deps = makeSessionManagerDeps(roots, "demo", {}, { scheduler: makeManualScheduler() });
    const sessionManager = createSessionManager(deps);
    vi.spyOn(sessionManager, "refresh").mockResolvedValue({ added: [] });
    const router = createRouter({ base: roots.base, proj: "demo", sessionManager });
    const surface = createMarkdownSurface({ ...roots, proj: "demo", sessionManager, router });
    let entered!: () => void;
    let release!: () => void;
    const startedWriting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const writing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.mocked(handleProjectNoteTriggers).mockReset().mockResolvedValue(undefined);
    if (phase === "interval") write.mockResolvedValueOnce(undefined);
    write.mockImplementationOnce(() => {
      entered();
      return writing;
    });
    const startup = surface.start(router);
    try {
      if (phase === "interval") {
        await startup;
        vi.advanceTimersToNextTimer();
      }
      await startedWriting;
      const finished = vi.fn();
      const stopping = surface.stop().then(finished);
      await Promise.resolve();
      expect(finished).not.toHaveBeenCalled();
      release();
      await Promise.all([startup, stopping]);
      expect(vi.getTimerCount()).toBe(0);
      expect(write).toHaveBeenCalledTimes(phase === "interval" ? 2 : 1);
    } finally {
      release();
      await startup;
      await surface.stop();
      vi.useRealTimers();
    }
  },
);
