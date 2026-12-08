import type { ChildProcess } from "node:child_process";
import { chmodSync, constants, copyFileSync } from "node:fs";
import { join } from "node:path";
import { inject, type TestContext, vi } from "vitest";
import { withTimeout } from "../../src/engines/acp/lifecycle.js";
import type { EngineDriverDescriptor, EngineSession, OpenCtx } from "../../src/engines/types.js";
import { openRunCaseSync } from "./run-ownership.js";

const launches = vi.hoisted(() => new Map<string, (start: () => ChildProcess) => ChildProcess>());

vi.mock("../../src/engines/acp/spawn.js", async (load) => {
  const real = await load<typeof import("../../src/engines/acp/spawn.js")>();
  return {
    ...real,
    spawnEngine(...args: Parameters<typeof real.spawnEngine>) {
      const launch = launches.get(args[0]);
      if (!launch) throw new Error("이번 사례가 준비한 ACP 실행 파일을 찾을 수 없습니다.");
      return launch(() => real.spawnEngine(...args));
    },
  };
});

// 드라이버는 open()의 첫 await 전에 바이너리와 자식 환경을 읽는다.
function withEngineEnvironment<T>(bin: string, settings: NodeJS.ProcessEnv, start: () => T): T {
  const saved = new Map<string, string | undefined>();
  const keys = new Set([
    "ADDE_ACP_BIN",
    ...Object.keys(process.env).filter((key) => key.startsWith("FAKE_ACP_")),
    ...Object.keys(settings),
  ]);
  try {
    for (const key of keys) {
      saved.set(key, process.env[key]);
      const value = key === "ADDE_ACP_BIN" ? bin : settings[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return start();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function waitForChildClose(child: ChildProcess, closed: Promise<void>) {
  const wait = () =>
    withTimeout(closed, 2_000, () => new Error("ACP 자식의 close를 확인하지 못했습니다."));
  try {
    await wait();
  } catch (error) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
      throw error;
    child.kill("SIGKILL");
    await wait();
  }
}

/** 한 드라이버 사례의 실행 파일·기록과 open()이 만든 실제 자식 핸들을 함께 소유한다. */
export function ownAcpDriverTest(onTestFinished: TestContext["onTestFinished"]) {
  let finish: () => void | Promise<void> = () => {};
  onTestFinished(() => finish(), 15_000);
  const owner = openRunCaseSync(inject("addeOwnedRun"));
  const bin = join(owner.root, "fake-acp-agent.mjs");
  const env: Partial<Record<`FAKE_ACP_${string}`, string>> = {};
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let opening: Promise<EngineSession> | undefined;

  finish = async () => {
    launches.delete(bin);
    const errors: unknown[] = [];
    try {
      if (opening) {
        const stopped = opening.then(
          async (session) => {
            await session.close();
            if (!child) throw new Error("열린 ACP 세션의 자식 핸들을 확인하지 못했습니다.");
          },
          () => {},
        );
        await withTimeout(stopped, 8_000, () => new Error("ACP 세션 종료 대기 시간 초과"));
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      if (child && closed) await waitForChildClose(child, closed);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "ACP 세션과 자식 종료 실패");
    owner.removeAfterClose();
  };

  copyFileSync(
    new URL("../fixtures/fake-acp-agent.mjs", import.meta.url),
    bin,
    constants.COPYFILE_EXCL,
  );
  chmodSync(bin, 0o755);
  launches.set(bin, (start) => {
    if (child) throw new Error("이 ACP 사례에는 이미 자식이 등록되었습니다.");
    const bind = owner.reserve("node");
    const handle = start();
    child = handle;
    closed = new Promise((resolve) => handle.once("close", () => resolve()));
    bind();
    return handle;
  });

  return {
    root: owner.root,
    env,
    get childPid() {
      return child?.pid;
    },
    open(driver: Pick<EngineDriverDescriptor, "open">, ctx: OpenCtx) {
      if (opening) throw new Error("이 ACP 사례에는 이미 open 요청이 있습니다.");
      opening = withEngineEnvironment(bin, env, () => driver.open(ctx)).then((session) => {
        let closing: Promise<void> | undefined;
        return {
          ...session,
          close: () => (closing ??= Promise.resolve().then(() => session.close())),
        };
      });
      return opening;
    },
  };
}
