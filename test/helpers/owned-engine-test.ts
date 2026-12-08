import { type ChildProcess } from "node:child_process";
import { type WriteStream } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { inject, type TestContext, vi } from "vitest";
import { withTimeout } from "../../src/engines/acp/lifecycle.js";
import { spawnEngine } from "../../src/engines/acp/spawn.js";
import { openRunCaseSync, type RunCase } from "./run-ownership.js";

type Captures = {
  rotations: Promise<void>[];
  writers: Map<WriteStream, Promise<void>>;
};

const observing = vi.hoisted(() => ({
  child: undefined as ((child: ChildProcess) => void) | undefined,
  paths: new Map<string, Captures>(),
}));

vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return {
    ...real,
    spawn(...args: Parameters<typeof real.spawn>) {
      const child = real.spawn(...args);
      observing.child?.(child);
      return child;
    },
  };
});

vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return {
    ...real,
    createWriteStream(...args: Parameters<typeof real.createWriteStream>) {
      const stream = real.createWriteStream(...args);
      if (typeof args[0] === "string") {
        observing.paths.get(args[0])?.writers.set(stream, closed(stream));
      }
      return stream;
    },
  };
});

vi.mock("../../src/shared/log-rotate.js", async (load) => {
  const real = await load<typeof import("../../src/shared/log-rotate.js")>();
  return {
    ...real,
    rotateGenerations(...args: Parameters<typeof real.rotateGenerations>) {
      const rotation = real.rotateGenerations(...args);
      observing.paths.get(args[0])?.rotations.push(rotation);
      return rotation;
    },
  };
});

function closed(resource: ChildProcess | WriteStream): Promise<void> {
  return new Promise((resolve) => resource.once("close", () => resolve()));
}

const waitMs = 2_000;

async function waitForAll(pending: Promise<void>[], label: string): Promise<void> {
  const failed = (await Promise.allSettled(pending)).filter((item) => item.status === "rejected");
  if (failed.length)
    throw new AggregateError(
      failed.map((item) => item.reason),
      label,
    );
}

async function closeChildForTest(child: ChildProcess, done: Promise<void>): Promise<void> {
  // 정상 스크립트가 마지막 stderr 바이트를 내보낼 시간을 준다.
  try {
    await withTimeout(done, waitMs, () => new Error("Node 자식이 종료되지 않았습니다."));
  } catch (error) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
      throw error;
    child.kill("SIGKILL");
    await withTimeout(done, waitMs, () => new Error("Node 자식의 close를 확인하지 못했습니다."));
  }
}

export function ownEngineTest(onTestFinished: TestContext["onTestFinished"]) {
  const children = new Map<ChildProcess, Promise<void>>();
  const childErrors: Error[] = [];
  const captures: Captures = { rotations: [], writers: new Map() };
  const paths = new Set<string>();
  let logCase: RunCase | undefined;
  let sealing = false;
  let ownershipLost = false;

  onTestFinished(async () => {
    sealing = true;
    try {
      await waitForAll(
        Array.from(children, ([child, done]) => closeChildForTest(child, done)),
        "Node 자식 종료 실패",
      );
      if (ownershipLost)
        throw new Error("엔진 자원 소유를 확인하지 못해 시험 경로를 보존했습니다.");
      // 입력 파이프가 닫힌 뒤에는 새 회전이 없다. spawnEngine의 선등록된 성공 핸들러가
      // 원 회전 Promise에서 동기적으로 교체 스트림을 열므로, 여기서 그 스트림까지 보인다.
      await withTimeout(
        Promise.allSettled(captures.rotations),
        waitMs,
        () => new Error("로그 회전 대기 시간 초과"),
      );
      const closing = Array.from(captures.writers, async ([writer, done]) => {
        if (!writer.writableEnded && !writer.destroyed) writer.end();
        await done;
      });
      await withTimeout(
        waitForAll(closing, "로그 파일 종료 실패"),
        waitMs,
        () => new Error("로그 파일 close 대기 시간 초과"),
      );
      logCase?.removeAfterClose();
      if (childErrors.length) throw new AggregateError(childErrors, "시험 자식 오류");
    } finally {
      for (const path of paths) observing.paths.delete(path);
    }
  }, 10_000);

  return {
    openLogDirectory() {
      if (sealing) throw new Error("종료한 시험에서 요청한 임시 경로입니다.");
      logCase ??= openRunCaseSync(inject("addeOwnedRun"));
      return logCase.root;
    },
    spawnEngine(...args: Parameters<typeof spawnEngine>) {
      if (sealing) throw new Error("종료한 시험에서 엔진을 기동할 수 없습니다.");
      const path = args[2]?.stderrPath;
      if (path !== undefined) {
        const tail = logCase && relative(logCase.root, path);
        if (
          !tail ||
          tail === ".." ||
          isAbsolute(tail) ||
          tail.startsWith(".." + sep) ||
          (observing.paths.has(path) && observing.paths.get(path) !== captures)
        )
          throw new Error("이 시험의 임시 경로만 로그로 열 수 있습니다.");
        paths.add(path);
        observing.paths.set(path, captures);
      }
      const previous = observing.child;
      const writersBefore = captures.writers.size;
      const bindChild = logCase?.reserve("node");
      observing.child = (child) => {
        child.on("error", (error) => childErrors.push(error));
        children.set(child, closed(child));
        bindChild?.();
      };
      try {
        const child = spawnEngine(...args);
        const sawSpawn = children.has(child);
        if (!sawSpawn) observing.child(child);
        if (!sawSpawn || (path !== undefined && writersBefore === captures.writers.size)) {
          ownershipLost = true;
          throw new Error("엔진의 직접 자식 또는 로그 쓰기 스트림을 관측하지 못했습니다.");
        }
        return child;
      } finally {
        observing.child = previous;
      }
    },
  };
}
