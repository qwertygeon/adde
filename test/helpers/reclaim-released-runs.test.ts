import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, expect, inject, it, vi, type TestContext } from "vitest";
import type { TestProject } from "vitest/node";
import { identity, ownerFile, registerRunOwner } from "./prior-test-runs.js";
import {
  initializeRunOwnership,
  openFixturePair,
  openRunCaseSync,
  type Run,
} from "./run-ownership.js";
import { applyReleasedSteps, type ReclaimIO } from "./reclaim-released-runs.js";

function id(path: string) {
  return identity(fs.lstatSync(path, { bigint: true }));
}
function realm(ctx: TestContext) {
  const lab = join(
    dirname(inject("addeOwnedRun").control.path),
    ".adde-reclaim-example-" + randomUUID() + ".log",
  );
  fs.mkdirSync(lab, { mode: 0o700 });
  const labId = id(lab),
    tmp = join(lab, "tmp"),
    closes: (() => void)[] = [];
  fs.mkdirSync(tmp, { mode: 0o700 });
  vi.stubEnv("TMPDIR", tmp);
  const logs: {
    control: string;
    removed: string[];
    alreadyAbsent: string[];
    kept: { path: string; reason: string }[];
  }[] = [];
  const diagnostics: { control: string; execution: string }[] = [];
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    if (line.startsWith("이전 시험 회수 결과 ") || line.startsWith("이전 시험 자원 보존 "))
      logs.push(JSON.parse(line.slice(line.indexOf("{"))));
    if (line.startsWith("이전 Vitest globalSetup의 등록 및 종료 판정 "))
      diagnostics.push(JSON.parse(line.slice(line.indexOf("{"))));
  });
  ctx.onTestFinished(() => {
    Object.assign(ctx.task.meta, { reclaim: logs });
    for (const close of closes) close();
    if (id(lab) !== labId) throw Error("예제 위치 교체");
    // 아래 재귀 정리는 시험이 독점 생성한 예제의 마지막 회수다. 회수 후보는 빈 폴더만 지운다.
    fs.rmSync(lab, { recursive: true });
  });
  function owner(label: string, project = lab) {
    const path = join(project, ".adde-test-run-" + label);
    fs.mkdirSync(path, { mode: 0o700 });
    const run: Run = {
      control: { path, identity: id(path) },
      name: "adde-test-" + randomUUID(),
      marker: ".owner-" + randomUUID(),
    };
    const handle = registerRunOwner(run);
    expect(handle.supported).toBe(true);
    closes.push(handle.close);
    return { run, close: handle.close };
  }
  function scan(project = lab) {
    const start = logs.length;
    const fixture = initializeRunOwnership({
      config: { root: project },
      provide: () => {},
    } as unknown as TestProject);
    fixture.teardown();
    return logs.slice(start);
  }
  return { lab, tmp, owner, scan, diagnostics };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("메모리에서 첫 빈 폴더 회수 후 중단을 재개하며 바뀐 이웃과 새 파일을 보존한다", () => {
  const A = { path: "/memory", id: "1" },
    B = { path: "/memory/case", id: "2", parent: A };
  const C = { path: B.path + "/released", id: "3", parent: B },
    D = { path: B.path + "/node-1", id: "4", parent: B };
  const ids = new Map([
    [A.path, A.id],
    [B.path, B.id],
    [C.path, C.id],
    [D.path, D.id],
    ["/memory/other", "5"],
  ]);
  const result = () => ({
    control: "example",
    removed: [] as string[],
    alreadyAbsent: [] as string[],
    kept: [],
  });
  let interrupted = true;
  const io: ReclaimIO = {
    identity: (p) => ids.get(p),
    hash: () => {
      throw Error("파일 읽기 없음");
    },
    names: (p) => [...ids.keys()].filter((k) => dirname(k) === p).map((k) => basename(k)),
    remove(p) {
      if (interrupted && p === D.path) throw Error("중단");
      ids.delete(p);
    },
  };
  const first = result();
  expect(() => applyReleasedSteps([C, D, B], first, io)).toThrow("중단");
  expect(first.removed).toEqual([C.path]);
  ids.set(D.path, "replacement");
  const retry = result();
  expect(() => applyReleasedSteps([C, D, B], retry, io)).toThrow("교체");
  expect(retry.alreadyAbsent).toEqual([C.path]);
  expect(ids.get(D.path)).toBe("replacement");
  ids.set(D.path, D.id);
  ids.set(B.path + "/sample", "6");
  expect(() => applyReleasedSteps([C, D, B], result(), io)).toThrow("계획 밖의 항목");
  expect(ids.get(B.path + "/sample")).toBe("6");
  ids.delete(B.path + "/sample");
  interrupted = false;
  const last = result();
  applyReleasedSteps([C, D, B], last, io);
  expect(last.alreadyAbsent).toEqual([C.path]);
  expect(last.removed).toEqual([D.path, B.path]);
  expect(ids.get("/memory/other")).toBe("5");
});

it.skipIf(process.platform !== "darwin")(
  "체크아웃을 가리키는 심볼릭 링크에서 시작해 같은 물리 작업본의 종료된 사례를 회수한다",
  (ctx) => {
    const f = realm(ctx);
    const alias = join(f.lab, "worktree-alias");
    fs.symlinkSync(f.lab, alias);
    const old = f.owner("Root01");
    const pair = openFixturePair(old.run, "ok-");
    pair.release();
    old.close();
    expect(f.scan(alias).some((r) => r.removed.includes(old.run.control.path))).toBe(true);
    expect(fs.existsSync(dirname(pair.base))).toBe(false);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "이전 형식, 같은 볼륨의 다른 작업본 이동, 등록되지 않은 위치 파일을 보존한다",
  (ctx) => {
    const f = realm(ctx);
    const other = join(f.lab, "other-checkout");
    fs.mkdirSync(other);
    const moved = f.owner("Moved1", other);
    const legacy = f.owner("Legacy");
    const extra = f.owner("Loose1");
    for (const old of [moved, legacy, extra]) {
      openFixturePair(old.run, "ok-").release();
      old.close();
    }
    const placed = join(f.lab, basename(moved.run.control.path));
    fs.renameSync(moved.run.control.path, placed);
    expect(id(placed)).toBe(moved.run.control.identity);
    const oldOwner = join(legacy.run.control.path, ownerFile);
    const record = JSON.parse(fs.readFileSync(oldOwner, "utf8"));
    const root = record.root;
    delete record.project;
    delete record.root;
    fs.writeFileSync(oldOwner, JSON.stringify({ ...record, version: 1 }));
    const oldLocation = join(legacy.run.control.path, "location");
    fs.writeFileSync(oldLocation, root, { flag: "wx", mode: 0o600 });
    const newLocation = join(extra.run.control.path, "location");
    const newRoot = join(f.tmp, extra.run.name);
    fs.writeFileSync(newLocation, newRoot, { flag: "wx", mode: 0o600 });
    const before = [placed, oldLocation, newLocation, newRoot].map(id);
    const rows = f.scan();
    expect(rows.every((r) => r.removed.length === 0)).toBe(true);
    for (const [p, reason] of [
      [placed, "worktree-mismatch"],
      [legacy.run.control.path, "worktree-origin-unverified"],
      [extra.run.control.path, "임시 루트 등록 미확인"],
    ] as const)
      expect(
        rows.find((r) => r.control === basename(p))?.kept.some((k) => k.reason.includes(reason)),
      ).toBe(true);
    expect([placed, oldLocation, newLocation, newRoot].map(id)).toEqual(before);
    expect(fs.readFileSync(oldLocation, "utf8")).toBe(root);
    expect(fs.readFileSync(newLocation, "utf8")).toBe(newRoot);
  },
);

it.skipIf(process.platform !== "darwin").for(["", '{"version":2'])(
  "불완전한 미게시 계획을 보존하면서 원 기록으로 빈 자원 회수를 재시도한다 (%j)",
  (contents, ctx) => {
    const f = realm(ctx);
    const old = f.owner("Draft1");
    const pair = openFixturePair(old.run, "ok-");
    pair.release();
    old.close();
    const file = join(f.lab, ".adde-reclaim-Draft1." + old.run.control.identity + ".log");
    const pending = file + "." + randomUUID() + ".pending.log";
    fs.writeFileSync(pending, contents, { flag: "wx", mode: 0o600 });
    const rows = f.scan();
    expect(rows.some((r) => r.kept.some((n) => n.path === pending))).toBe(true);
    expect(rows.some((r) => r.removed.includes(old.run.control.path))).toBe(true);
    expect(fs.readFileSync(pending, "utf8")).toBe(contents);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(dirname(pair.base))).toBe(false);
  },
);

it.skipIf(process.platform !== "darwin")(
  "계획 게시 직후 중단되면 한 파일로 연결된 임시 이름을 확인하고 원 계획을 재개한다",
  (ctx) => {
    const f = realm(ctx);
    const old = f.owner("Link01");
    const pair = openFixturePair(old.run, "ok-");
    pair.release();
    old.close();
    const file = join(f.lab, ".adde-reclaim-Link01." + old.run.control.identity + ".log");
    const native = fs.unlinkSync;
    const stop = vi.spyOn(fs, "unlinkSync").mockImplementation((p) => {
      if (String(p).endsWith(".pending.log")) throw Error("게시 직후 중단");
      native(p);
    });
    const first = f.scan().find((r) => r.control === basename(old.run.control.path))!;
    stop.mockRestore();
    expect(first.removed).toEqual([]);
    expect(first.kept.some((k) => k.reason.includes("게시 직후 중단"))).toBe(true);
    expect(fs.existsSync(join(dirname(pair.base), "released"))).toBe(true);
    const pending = file + "." + JSON.parse(fs.readFileSync(file, "utf8")).draft + ".pending.log";
    expect(id(file)).toBe(id(pending));
    expect(fs.statSync(file).nlink).toBe(2);
    const last = f.scan().find((r) => r.control === first.control)!;
    expect(last.removed).toContain(old.run.control.path);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(pending)).toBe(false);
  },
);

it.skipIf(process.platform !== "darwin")(
  "조회 뒤 같은 이름의 회수 계획이 생기면 내용을 덮거나 원 자원을 지우지 않는다",
  (ctx) => {
    const f = realm(ctx);
    const old = f.owner("Taken1");
    const pair = openFixturePair(old.run, "ok-");
    pair.release();
    old.close();
    const file = join(f.lab, ".adde-reclaim-Taken1." + old.run.control.identity + ".log");
    const link = fs.linkSync;
    const replace = vi.spyOn(fs, "linkSync").mockImplementation((pending, published) => {
      fs.writeFileSync(published, "first publisher", { flag: "wx", mode: 0o600 });
      link(pending, published);
    });
    const first = f.scan().find((r) => r.control === basename(old.run.control.path))!;
    replace.mockRestore();
    expect(first.kept.some((k) => k.reason.includes("먼저 생겨"))).toBe(true);
    expect(first.removed).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("first publisher");
    expect(fs.existsSync(dirname(pair.base))).toBe(true);
    expect(fs.readdirSync(f.lab).some((name) => name.endsWith(".pending.log"))).toBe(false);
  },
);

it.skipIf(process.platform !== "darwin")(
  "두 released 사례와 닫힌 자식 표식을 회수하고 활성 동료와 이전 형식의 파일을 보존한다",
  (ctx) => {
    const f = realm(ctx),
      old = f.owner("Old001"),
      active = f.owner("Live01"),
      control = old.run.control.path;
    const item = openRunCaseSync(old.run);
    item.createBaseAndVault();
    item.reserve("node")();
    item.reserve("daemon-group")();
    item.removeAfterClose();
    const pair = openFixturePair(old.run, "v2-");
    pair.release();
    old.close();
    const live = openRunCaseSync(active.run),
      sample = join(live.root, "sample");
    fs.writeFileSync(sample, "unchanged", { flag: "wx" });
    const oldFormat = join(f.lab, ".adde-test-run-Leg001");
    fs.mkdirSync(oldFormat, { mode: 0o700 });
    fs.writeFileSync(join(oldFormat, "location"), "legacy", { flag: "wx" });
    const before = id(sample),
      root = dirname(dirname(item.root)),
      rows = f.scan();
    const done = rows.find((r) => r.control === basename(control))!;
    expect(done.kept).toEqual([]);
    expect(done.alreadyAbsent).toEqual([]);
    for (const p of [
      root,
      control,
      dirname(item.root),
      dirname(pair.base),
      join(dirname(item.root), "node-1"),
      join(dirname(item.root), "daemon-group-2"),
      join(control, ownerFile),
    ])
      expect(done.removed).toContain(p);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(control)).toBe(false);
    expect(id(sample)).toBe(before);
    expect(fs.readFileSync(sample, "utf8")).toBe("unchanged");
    expect(rows.some((r) => r.kept.some((k) => k.reason === "exclusive-lock-held"))).toBe(true);
    expect(fs.readFileSync(join(oldFormat, "location"), "utf8")).toBe("legacy");
    expect(f.scan().every((r) => r.removed.length === 0)).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "같은 종료 실행의 확인된 사례만 회수하고 미해제 그룹·파일과 출처 미확인 항목은 보존한다",
  (ctx) => {
    const f = realm(ctx),
      old = f.owner("Mixed1"),
      good = openFixturePair(old.run, "ok-");
    good.release();
    const unsafe = openRunCaseSync(old.run);
    unsafe.reserve("daemon-group")();
    const sample = join(unsafe.root, "still-open");
    fs.writeFileSync(sample, "keep", { flag: "wx" });
    const sid = id(sample);
    const untrusted = openFixturePair(old.run, "other-");
    untrusted.release();
    const extra = join(dirname(untrusted.base), "foreign");
    fs.writeFileSync(extra, "other", { flag: "wx" });
    const root = join(f.tmp, old.run.name),
      unknown = join(root, "unlisted");
    fs.writeFileSync(unknown, "outside ticket", { flag: "wx" });
    old.close();
    const native = fs.rmdirSync;
    const stop = vi.spyOn(fs, "rmdirSync").mockImplementation((p) => {
      if (p === dirname(good.base)) throw Error("부분 회수 중단");
      return native(p);
    });
    const first = f.scan().find((r) => r.removed.length)!;
    stop.mockRestore();
    expect(first.removed).toEqual([join(dirname(good.base), "released")]);
    expect(first.kept.some((k) => k.path === unknown)).toBe(true);
    const rows = f.scan(),
      done = rows.find((r) => r.removed.length)!;
    expect(done.alreadyAbsent).toEqual(first.removed);
    expect(done.removed).toContain(dirname(good.base));
    expect(done.removed).not.toContain(root);
    expect(done.kept.some((k) => k.reason.includes("자식·그룹·파이프 종료 미확인"))).toBe(true);
    expect(done.kept.some((k) => k.reason.includes("등록되지 않은 사례 항목"))).toBe(true);
    expect(done.kept.some((k) => k.path === unknown)).toBe(true);
    expect(id(sample)).toBe(sid);
    expect(fs.readFileSync(extra, "utf8")).toBe("other");
    expect(fs.readFileSync(unknown, "utf8")).toBe("outside ticket");
    expect(fs.existsSync(join(old.run.control.path, ownerFile))).toBe(true);
    expect(f.scan().every((r) => r.removed.length === 0)).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "동시 회수자는 잠금에서 멈추고 중단 전 삭제된 경로를 다음 실행이 보고한다",
  (ctx) => {
    const f = realm(ctx),
      old = f.owner("Race01"),
      pair = openFixturePair(old.run, "race-");
    pair.release();
    old.close();
    const ticket = dirname(pair.base),
      native = fs.rmdirSync,
      inner: ReturnType<typeof f.scan>[] = [];
    const spy = vi.spyOn(fs, "rmdirSync").mockImplementation((p) => {
      if (p === ticket) {
        inner.push(f.scan());
        throw Error("사례 회수 중단 예제");
      }
      return native(p);
    });
    const first = f.scan();
    spy.mockRestore();
    expect(
      first.some(
        (r) =>
          r.removed.includes(join(ticket, "released")) &&
          r.kept.some((k) => k.reason.includes("중단 예제")),
      ),
    ).toBe(true);
    expect(inner).toHaveLength(1);
    expect(inner[0]!.some((r) => r.kept.some((k) => k.reason.includes("잠금")))).toBe(true);
    const original = f.diagnostics.filter((r) => r.control === basename(old.run.control.path));
    expect(original.map((r) => r.execution)).toEqual(["ended", "ended"]);
    expect(fs.existsSync(ticket)).toBe(true);
    const receipt = fs.readdirSync(f.lab).find((n) => n.startsWith(".adde-reclaim-"))!;
    expect(receipt).toBeTruthy();
    const second = f.scan().find((r) => r.alreadyAbsent.length)!;
    expect(second.alreadyAbsent).toContain(join(ticket, "released"));
    expect(second.removed).toContain(ticket);
    expect(fs.existsSync(old.run.control.path)).toBe(false);
    expect(fs.existsSync(join(f.lab, receipt))).toBe(false);
  },
);

it.skipIf(process.platform !== "darwin")(
  "소유 기록 제거 뒤 중단돼도 원 제어 폴더만 마무리하고 같은 위치의 교체본은 남긴다",
  (ctx) => {
    const f = realm(ctx);
    for (const [name, replace] of [
      ["Clean1", false],
      ["Swap01", true],
    ] as const) {
      const old = f.owner(name),
        c = old.run.control.path;
      const pair = openFixturePair(old.run, "final-");
      pair.release();
      old.close();
      const native = fs.rmdirSync,
        spy = vi.spyOn(fs, "rmdirSync").mockImplementation((p) => {
          if (p === c) throw Error("마지막 rmdir 중단");
          return native(p);
        });
      const first = f.scan().find((r) => r.control === basename(c) && r.removed.length)!;
      spy.mockRestore();
      expect(first.removed).toContain(join(c, ownerFile));
      expect(fs.readdirSync(c)).toEqual([]);
      if (replace) {
        fs.renameSync(c, c + "-original");
        fs.mkdirSync(c, { mode: 0o700 });
        fs.writeFileSync(join(c, "sample"), "new", { flag: "wx" });
      }
      const second = f.scan().find((r) => r.control === basename(c))!;
      if (replace) {
        expect(second.kept.some((k) => k.reason.includes("교체"))).toBe(true);
        expect(fs.readFileSync(join(c, "sample"), "utf8")).toBe("new");
      } else {
        expect(second.alreadyAbsent).toContain(join(c, ownerFile));
        expect(second.removed).toEqual([c]);
        expect(fs.existsSync(c)).toBe(false);
      }
    }
  },
);

it.skipIf(process.platform !== "darwin")(
  "등록 자원이 없는 실행은 제어 기록만 회수하고 자원보다 먼저 사라진 원 소유 기록은 설명을 남긴다",
  (ctx) => {
    const f = realm(ctx),
      pure = f.owner("NoCase");
    pure.close();
    expect(f.scan().find((r) => r.control === basename(pure.run.control.path))?.removed).toEqual([
      join(pure.run.control.path, ownerFile),
      pure.run.control.path,
    ]);
    expect(fs.readdirSync(f.tmp)).toEqual([]);
    const old = f.owner("Lost01"),
      item = openRunCaseSync(old.run);
    item.removeAfterClose();
    old.close();
    const ticket = dirname(item.root),
      native = fs.rmdirSync;
    const spy = vi.spyOn(fs, "rmdirSync").mockImplementation((p) => {
      if (p === ticket) throw Error("사례 회수 중단");
      return native(p);
    });
    const first = f.scan().find((r) => r.removed.length)!;
    spy.mockRestore();
    expect(first.removed).toEqual([join(ticket, "released")]);
    fs.unlinkSync(join(old.run.control.path, ownerFile));
    const next = f.scan();
    expect(next.every((r) => !r.removed.length)).toBe(true);
    expect(next.some((r) => r.kept.some((k) => k.reason.includes("소유 기록이 먼저 사라짐")))).toBe(
      true,
    );
    expect(fs.existsSync(ticket)).toBe(true);
    expect(fs.readdirSync(f.lab).some((n) => n.startsWith(".adde-reclaim-"))).toBe(true);
  },
);

it.skipIf(process.platform !== "darwin")(
  "현재 TMPDIR의 별칭은 같은 물리 루트에서만 허용하고 바뀐 대상의 같은 이름은 보존한다",
  (ctx) => {
    const f = realm(ctx),
      alias = join(f.lab, "tmp-alias"),
      other = join(f.lab, "other");
    fs.symlinkSync(f.tmp, alias);
    fs.mkdirSync(other);
    vi.stubEnv("TMPDIR", alias);
    const first = f.owner("Alias1"),
      a = openFixturePair(first.run, "ok-");
    a.release();
    first.close();
    const firstRows = f.scan();
    expect(
      firstRows.find((r) => r.control === basename(first.run.control.path))?.removed,
    ).toContain(join(f.tmp, first.run.name));
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
    const second = f.owner("Alias2"),
      b = openFixturePair(second.run, "changed-");
    b.release();
    second.close();
    fs.unlinkSync(alias);
    fs.symlinkSync(other, alias);
    const otherRoot = join(other, second.run.name);
    fs.mkdirSync(otherRoot);
    fs.writeFileSync(join(otherRoot, "sample"), "other owner", { flag: "wx" });
    const after = f.scan().find((r) => r.control === basename(second.run.control.path))!;
    expect(after.removed).toEqual([]);
    expect(after.kept.some((k) => k.reason.includes("실행 루트 교체"))).toBe(true);
    expect(fs.existsSync(join(f.tmp, second.run.name))).toBe(true);
    expect(fs.readFileSync(join(otherRoot, "sample"), "utf8")).toBe("other owner");
  },
);

it.skipIf(process.platform !== "darwin")(
  "허용 범위 밖 위치·교체된 루트·판독할 수 없는 계획에서는 회수를 시작하지 않는다",
  (ctx) => {
    const f = realm(ctx),
      old = f.owner("Guard1"),
      item = openRunCaseSync(old.run);
    item.removeAfterClose();
    old.close();
    const root = join(f.tmp, old.run.name);
    const sibling = join(f.lab, "separate-tmp");
    fs.mkdirSync(sibling);
    vi.stubEnv("TMPDIR", sibling);
    expect(f.scan().some((r) => r.kept.some((k) => k.reason.includes("상위 경로 밖")))).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
    vi.stubEnv("TMPDIR", f.tmp);
    fs.renameSync(root, root + "-original");
    fs.mkdirSync(root, { mode: 0o700 });
    fs.writeFileSync(join(root, "sample"), "replacement", { flag: "wx" });
    expect(f.scan().some((r) => r.kept.some((k) => k.reason.includes("실행 루트 교체")))).toBe(
      true,
    );
    expect(fs.readFileSync(join(root, "sample"), "utf8")).toBe("replacement");
    const stale = join(f.lab, ".adde-reclaim-Guard1." + old.run.control.identity + ".log");
    fs.writeFileSync(stale, "{", { flag: "wx", mode: 0o600 });
    expect(f.scan().some((r) => r.kept.some((k) => k.path === stale))).toBe(true);
    expect(fs.existsSync(stale)).toBe(true);
    expect(fs.readFileSync(join(root, "sample"), "utf8")).toBe("replacement");
  },
);
