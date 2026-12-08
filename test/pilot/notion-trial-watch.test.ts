import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readNotionProjectConfig } from "../../scripts/notion-read.js";
import { notionTrialWatchCommand } from "../../scripts/notion-trial-watch.js";
import {
  readNotionTrialReadiness,
  type NotionTrialReadiness,
} from "../../src/pilot/notion-orca/trial-readiness.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  open: vi.fn(),
  realpath: vi.fn(),
}));
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setTimeout: vi.fn(),
}));
vi.mock("../../scripts/notion-read.js", () => ({ readNotionProjectConfig: vi.fn() }));
vi.mock("../../src/pilot/notion-orca/trial-readiness.js", async (original) => ({
  ...(await original<typeof import("../../src/pilot/notion-orca/trial-readiness.js")>()),
  readNotionTrialReadiness: vi.fn(),
}));

const args = ["--project", "notion-orca-pilot"];
const watchArgs = [...args, "--watch"];
const config = { token: "fixture-token", inboxId: "fixture-inbox", workId: "fixture-work" };
const binding = {
  submissionId: "fixture-submission",
  pageId: "fixture-page",
  authorizedUserId: "fixture-user",
  instruction: { goal: "fixture-goal", constraints: "fixture-limits", completion: "fixture-end" },
  confirmationNotBefore: "2026-12-01T00:00:00.000Z",
};
const pending = { status: "held", reason: "confirmation-required" } as const;
const mismatch = {
  status: "held",
  reason: "confirmation-text-mismatch",
  mismatchCount: 1,
} as const;
const ready = {
  status: "ready",
  resultBlockId: "fixture-block",
  confirmationCommentId: "fixture-comment",
} as const;
const normalStat = {
  isFile: () => true,
  uid: process.getuid?.(),
  mode: 0o600,
  size: Buffer.byteLength(JSON.stringify(binding)),
};
const file = { stat: vi.fn(), readFile: vi.fn(), close: vi.fn() };
const read = vi.mocked(readNotionTrialReadiness);
const wait = vi.mocked(delay);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  signal.throwIfAborted();
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("Notion trial watch command", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("ADDE_HOME", "/fixture-adde");
    vi.mocked(realpath).mockResolvedValue("/canonical-adde");
    vi.mocked(readNotionProjectConfig).mockResolvedValue(config);
    vi.mocked(open).mockResolvedValue(file as unknown as FileHandle);
    file.stat.mockResolvedValue(normalStat);
    file.readFile.mockResolvedValue(JSON.stringify(binding));
    file.close.mockResolvedValue(undefined);
    read.mockRejectedValue(new Error("Unexpected readiness call"));
    wait.mockRejectedValue(new Error("Unexpected timer call"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("prints help and rejects out-of-scope invocation before loading anything", async () => {
    const { signal } = new AbortController();
    const write = vi.fn();
    expect(await notionTrialWatchCommand(["--help"], signal, write)).toBe(0);
    expect(write).toHaveBeenLastCalledWith(
      expect.stringContaining("--project notion-orca-pilot [--watch]"),
    );
    expect(await notionTrialWatchCommand(["--project", "other-project"], signal, write)).toBe(2);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("Usage:"), true);
    expect(vi.mocked(realpath)).not.toHaveBeenCalled();
    expect(vi.mocked(open)).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("checks once by default and reports a pending confirmation as held", async () => {
    read.mockResolvedValueOnce(pending);
    const { signal } = new AbortController();
    const write = vi.fn();

    expect(await notionTrialWatchCommand(args, signal, write)).toBe(1);
    expect(vi.mocked(realpath)).toHaveBeenCalledWith("/fixture-adde");
    expect(vi.mocked(readNotionProjectConfig)).toHaveBeenCalledWith("/canonical-adde", args[1]);
    expect(vi.mocked(open)).toHaveBeenCalledWith(
      "/canonical-adde/projects/notion-orca-pilot/pilot-trial-binding.json",
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    expect(file.readFile).toHaveBeenCalledWith({ encoding: "utf8", signal });
    expect(file.close).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledExactlyOnceWith(config, binding, expect.any(Function));
    expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(pending));
    expect(wait).not.toHaveBeenCalled();
  });
  it("checks the selected scope binding once without dispatch or a timer", async () => {
    const write = vi.fn();
    read.mockResolvedValueOnce(ready);
    expect(
      await notionTrialWatchCommand([...args, "--scope-tool"], new AbortController().signal, write),
    ).toBe(0);
    expect(vi.mocked(open).mock.calls[0]?.[0]).toEqual(
      expect.stringMatching(/\/pilot-scope-binding\.json$/u),
    );
    expect(write).toHaveBeenCalledExactlyOnceWith('{"status":"ready"}');
    expect(wait).not.toHaveBeenCalled();
  });

  it("prints the fixed mismatch reason and verified count for one check", async () => {
    const write = vi.fn();
    const sample = {
      ...mismatch,
      commentId: "fixture-comment-id",
      text: "fixture-only-comment",
      userId: "fixture-author",
    };
    read.mockResolvedValueOnce(sample);
    expect(
      await notionTrialWatchCommand([...args, "--scope-tool"], new AbortController().signal, write),
    ).toBe(1);
    expect(write.mock.calls).toEqual([[JSON.stringify(mismatch)]]);
    expect(wait).not.toHaveBeenCalled();
  });

  it("reads a mismatch without a count in the previous format", async () => {
    const prior = { status: "held", reason: "confirmation-text-mismatch" } as const;
    read.mockResolvedValueOnce(prior);
    const write = vi.fn();
    expect(await notionTrialWatchCommand(args, new AbortController().signal, write)).toBe(1);
    expect(write.mock.calls).toEqual([[JSON.stringify(prior)]]);
  });

  it("reports ten reads of one mismatch once and reports a second comment before the exact confirmation", async () => {
    const start = Date.parse("2026-12-01T11:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let now = start;
      vi.setSystemTime(now);
      const second = { ...mismatch, mismatchCount: 2 };
      for (const state of [
        pending,
        pending,
        ...Array<NotionTrialReadiness>(10).fill(mismatch),
        second,
        second,
        pending,
        mismatch,
        ready,
      ])
        read.mockResolvedValueOnce(state);
      wait.mockImplementation(async (ms) => {
        expect(ms).toBe(30_000);
        vi.setSystemTime((now += 30_000));
      });
      const write = vi.fn();
      expect(
        await notionTrialWatchCommand(
          [...watchArgs, "--scope-tool"],
          new AbortController().signal,
          write,
        ),
      ).toBe(0);
      expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
        pending,
        { ...mismatch, observedAt: new Date(start + 60_000).toISOString() },
        { ...second, observedAt: new Date(start + 360_000).toISOString() },
        { ...pending, observedAt: new Date(start + 420_000).toISOString() },
        { ...mismatch, observedAt: new Date(start + 450_000).toISOString() },
        { status: "ready", observedAt: new Date(start + 480_000).toISOString() },
      ]);
      expect(wait).toHaveBeenCalledTimes(16);
      expect(new Set(read.mock.calls.map(([, pinned]) => pinned)).size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the first read to settle, then waits 30 seconds before rechecking the same binding", async () => {
    const started = deferred<void>();
    const currentRead = deferred<NotionTrialReadiness>();
    const waiting = deferred<void>();
    const timer = deferred<void>();
    read
      .mockImplementationOnce(() => {
        started.resolve();
        return currentRead.promise;
      })
      .mockResolvedValueOnce(ready);
    wait.mockImplementationOnce(() => {
      waiting.resolve();
      return timer.promise;
    });
    const { signal } = new AbortController();
    const write = vi.fn();
    const result = notionTrialWatchCommand(watchArgs, signal, write);

    await started.promise;
    expect(wait).not.toHaveBeenCalled();
    currentRead.resolve(pending);
    await waiting.promise;
    expect(wait).toHaveBeenCalledExactlyOnceWith(30_000, undefined, { signal });
    expect(read).toHaveBeenCalledOnce();
    timer.resolve();

    expect(await result).toBe(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[1]).toBe(read.mock.calls[0]?.[1]);
    expect(vi.mocked(open)).toHaveBeenCalledOnce();
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      pending,
      { status: "ready", observedAt: expect.any(String) },
    ]);
  });

  it.each([
    { status: "held", reason: "binding-mismatch" },
    { status: "held", reason: "unavailable-result-block" },
    { status: "incomplete" },
  ] as const)("stops watch on $status $reason", async (status) => {
    read.mockResolvedValueOnce(status);
    const write = vi.fn();

    expect(await notionTrialWatchCommand(watchArgs, new AbortController().signal, write)).toBe(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(status));
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([{ isFile: () => false }, { uid: -1 }, { mode: 0o640 }, { size: 512_001 }])(
    "rejects an unsafe binding file before reading it",
    async (overrides) => {
      file.stat.mockResolvedValueOnce({ ...normalStat, ...overrides });
      const write = vi.fn();

      expect(await notionTrialWatchCommand(args, new AbortController().signal, write)).toBe(1);
      expect(file.readFile).not.toHaveBeenCalled();
      expect(file.close).toHaveBeenCalledOnce();
      expect(read).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledExactlyOnceWith('{"status":"incomplete"}');
    },
  );

  it("reports parse failure without printing the binding or filesystem details", async () => {
    file.readFile.mockResolvedValueOnce("fixture-secret-invalid-json");
    const write = vi.fn();

    expect(await notionTrialWatchCommand(args, new AbortController().signal, write)).toBe(1);
    expect(file.close).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith('{"status":"incomplete"}');
  });

  it("interrupts during the wait without starting another read", async () => {
    const waiting = deferred<void>();
    wait.mockImplementationOnce((_ms, _value, options) => {
      if (!options?.signal) throw new Error("Missing timer signal");
      waiting.resolve();
      return untilAborted(options.signal);
    });
    read.mockResolvedValueOnce(pending);
    const controller = new AbortController();
    const write = vi.fn();
    const result = notionTrialWatchCommand(watchArgs, controller.signal, write);

    await waiting.promise;
    controller.abort("SIGINT");

    expect(await result).toBe(130);
    expect(read).toHaveBeenCalledOnce();
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      pending,
      { status: "interrupted", observedAt: expect.any(String) },
    ]);
  });

  it.each(["controller", "adapter"])(
    "propagates abort from the %s to an in-flight request",
    async (source) => {
      const started = deferred<AbortSignal>();
      vi.stubGlobal(
        "fetch",
        vi.fn((_input, options: RequestInit) => {
          if (!options.signal) throw new Error("Missing request signal");
          started.resolve(options.signal);
          return untilAborted(options.signal);
        }),
      );
      const controller = new AbortController();
      const adapter = new AbortController();
      read.mockImplementationOnce(async (_config, _binding, http) => {
        if (!http) throw new Error("Missing request port");
        await http("https://example.invalid", { signal: adapter.signal }).catch(() => undefined);
        return { status: "incomplete" };
      });
      const write = vi.fn();
      const result = notionTrialWatchCommand(watchArgs, controller.signal, write);

      const signal = await started.promise;
      expect(signal.aborted).toBe(false);
      if (source === "controller") {
        controller.abort("SIGTERM");
        expect(await result).toBe(143);
        expect(write).toHaveBeenCalledExactlyOnceWith('{"status":"interrupted"}');
      } else {
        adapter.abort();
        expect(await result).toBe(1);
        expect(write).toHaveBeenCalledExactlyOnceWith('{"status":"incomplete"}');
      }
      expect(signal.aborted).toBe(true);
      expect(wait).not.toHaveBeenCalled();
    },
  );
});
