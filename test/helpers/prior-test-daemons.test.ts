import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, inject, it, vi, type TestContext } from "vitest";
import {
  daemonFile,
  exclusive,
  receiptFile,
  requestName,
  workerFile,
} from "./daemon-recovery-lease.mjs";
import { recoverPriorTestDaemons, registerTestDaemon } from "./prior-test-daemons.js";
import { openRunCaseSync, type Run } from "./run-ownership.js";
import { identity, previous, registerRunOwner } from "./test-run-registry.js";

function realm(ctx: TestContext) {
  const project = join(
    dirname(inject("addeOwnedRun").control.path),
    ".adde-reclaim-example-" + randomUUID() + ".log",
  );
  fs.mkdirSync(project, { mode: 0o700 });
  const projectId = identity(fs.lstatSync(project, { bigint: true }));
  const tmp = join(project, "tmp");
  fs.mkdirSync(tmp, { mode: 0o700 });
  vi.stubEnv("TMPDIR", tmp);
  const cleanup: (() => void)[] = [];
  ctx.onTestFinished(() => {
    vi.restoreAllMocks();
    for (const close of cleanup.reverse()) close();
    expect(identity(fs.lstatSync(project, { bigint: true }))).toBe(projectId);
    fs.rmSync(project, { recursive: true });
  });
  function owner(label: string) {
    const path = join(project, ".adde-test-run-" + label);
    fs.mkdirSync(path, { mode: 0o700 });
    const run: Run = {
      control: { path, identity: identity(fs.lstatSync(path, { bigint: true })) },
      name: "adde-test-" + randomUUID(),
      marker: ".owner-" + randomUUID(),
    };
    const handle = registerRunOwner(run);
    expect(handle.supported).toBe(true);
    cleanup.push(handle.close);
    return { run, close: handle.close };
  }
  const old = owner("Old001");
  const current = owner("New001");
  const item = openRunCaseSync(old.run);
  item.createBaseAndVault();
  item.reserve("daemon-group")();
  const base = join(item.root, "base");
  const args = [
    fileURLToPath(new URL("../../dist/cli/adde.js", import.meta.url)),
    "__daemon",
    "test",
  ];
  const lease = registerTestDaemon(args, base, join(base, "fake-acp-agent.mjs"), old.run)!;
  cleanup.push(lease.close);
  const [input] = Object.values(lease.env);
  const { path: slot, worker } = JSON.parse(input!) as { path: string; worker: string };
  const ordinary = join(item.root, "vault", "keep.md");
  fs.writeFileSync(ordinary, "keep", { flag: "wx" });
  const request = join(slot, requestName);
  const warnings: { state: string; requests: number; detail?: string }[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    const prefix = "이전 시험 데몬 종료 판정 ";
    if (line.startsWith(prefix)) warnings.push(JSON.parse(line.slice(prefix.length)));
  });
  function runRecovery(timeout?: number) {
    const found = previous(project, basename(old.run.control.path), current.run, true);
    expect(found).toBeDefined();
    return recoverPriorTestDaemons(project, current.run, [found!], timeout);
  }
  function ready() {
    const fd = fs.openSync(join(slot, daemonFile), fs.constants.O_RDWR | exclusive);
    let open = true;
    const close = () => {
      if (open) {
        open = false;
        fs.closeSync(fd);
      }
    };
    cleanup.push(close);
    const proof = JSON.stringify({ worker, pid: 63492 });
    fs.writeFileSync(fd, proof);
    return {
      close,
      complete: () => fs.writeFileSync(join(slot, receiptFile), proof, { mode: 0o600 }),
    };
  }
  return { old, lease, ordinary, request, slot, warnings, runRecovery, ready };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.skipIf(process.platform !== "darwin")(
  "이전 관리자가 종료돼도 원 워커가 살아 있으면 요청이 없고 기동 전 기록도 건너뛴다",
  async (ctx) => {
    const f = realm(ctx);
    const presence = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("원 워커가 살아 있거나 준비되지 않은 데몬의 PID를 조회하면 안 됩니다.");
    });
    f.old.close();
    await f.runRecovery();
    expect(f.warnings[0]).toMatchObject({ state: "worker-running", requests: 0 });
    f.lease.close();
    await f.runRecovery();
    expect(f.warnings[1]).toMatchObject({ state: "termination-unconfirmed", requests: 0 });
    expect(f.warnings[1]?.detail).toContain("준비");
    expect(presence).not.toHaveBeenCalled();
    expect(fs.existsSync(f.request)).toBe(false);
    expect(fs.readFileSync(f.ordinary, "utf8")).toBe("keep");
  },
);

it.skipIf(process.platform !== "darwin")(
  "동시 요청은 하나만 만들고 종료 회신 뒤 그룹 부재를 확인해도 일반 파일을 보존한다",
  async (ctx) => {
    const f = realm(ctx);
    const daemon = f.ready();
    f.old.close();
    f.lease.close();
    let running = true;
    const presence = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      expect(signal).toBe(0);
      if (running) return true;
      throw Object.assign(new Error("없음"), { code: "ESRCH" });
    });
    const requests = Promise.all([f.runRecovery(), f.runRecovery()]);
    expect(fs.existsSync(f.request)).toBe(true);
    daemon.complete();
    daemon.close();
    running = false;
    await requests;
    const requestCount = f.warnings.reduce((n, row) => n + row.requests, 0);
    expect(requestCount).toBe(1);
    expect(f.warnings.map((row) => row.state)).toEqual([
      "group-exit-confirmed",
      "group-exit-confirmed",
    ]);
    expect(presence).toHaveBeenCalledWith(-63492, 0);
    await f.runRecovery();
    expect(f.warnings[2]).toMatchObject({ state: "already-confirmed", requests: 0 });
    expect(fs.readFileSync(f.ordinary, "utf8")).toBe("keep");
  },
);

it.skipIf(process.platform !== "darwin")(
  "교체된 소유 파일의 내용이 같아도 대상에 요청하지 않는다",
  async (ctx) => {
    const f = realm(ctx);
    f.ready();
    f.old.close();
    f.lease.close();
    const path = join(f.slot, workerFile);
    fs.renameSync(path, path + ".original");
    fs.copyFileSync(path + ".original", path);
    await f.runRecovery();
    expect(f.warnings[0]).toMatchObject({ state: "termination-unconfirmed", requests: 0 });
    expect(fs.existsSync(f.request)).toBe(false);
  },
);
