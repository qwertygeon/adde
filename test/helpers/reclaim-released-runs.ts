import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  caseRecord,
  controlName,
  exclusive,
  identity,
  markerName,
  ownerFile,
  previous,
  readFlags,
  readRecord,
  runDiagnostic,
  runName,
  shared,
  type Finding,
} from "./test-run-registry.js";
import type { Run } from "./run-ownership.js";

const physical = z.string().regex(/^\d+-\d+--?\d+$/);
const child = /^(?:node|daemon-group)-[1-9][0-9]*$/;
const leaf = /^(?:released|(?:node|daemon-group)-[1-9][0-9]*)$/;
const receiptName = /^\.adde-reclaim-([A-Za-z0-9]{6})\.(\d+-\d+--?\d+)\.log$/;
const pendingName =
  /^(\.adde-reclaim-[A-Za-z0-9]{6}\.\d+-\d+--?\d+\.log)\.[a-f0-9-]{36}\.pending\.log$/;
const stamp = z.strictObject({ id: physical, hash: z.string().regex(/^[a-f0-9]{64}$/) });
const receipt = z.strictObject({
  version: z.literal(2),
  self: physical,
  draft: z.uuid(),
  host: z.string(),
  project: physical,
  control: z.string().regex(controlName),
  controlId: physical,
  owner: stamp,
  finish: z.boolean(),
  kept: z.array(z.strictObject({ path: z.string(), reason: z.string() })),
  root: z
    .strictObject({
      parent: physical,
      name: z.string().regex(runName),
      id: physical,
      marker: z.string().regex(markerName),
      markerId: physical,
      readyId: physical,
      requestedId: physical,
    })
    .nullable(),
  tickets: z.array(
    z.strictObject({
      tag: z.string().regex(caseRecord),
      tagId: physical,
      leaves: z.array(z.strictObject({ name: z.string().regex(leaf), id: physical })),
    }),
  ),
});
type Plan = z.infer<typeof receipt>;
type Note = { path: string; reason: string };
type Result = {
  control: string;
  removed: string[];
  alreadyAbsent: string[];
  kept: Note[];
  receipt?: string;
};
type Scope = { project: string; current: Run; supported: boolean; tempParent: () => string };
const limit = 1024 * 1024;

function refuse(reason: string, path: string): never {
  throw new Error(reason + " " + path);
}
function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
function stat(path: string) {
  return fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
}
function dirId(path: string) {
  const s = stat(path);
  if (!s?.isDirectory()) refuse("디렉터리 확인 실패", path);
  return identity(s);
}
function stampFile(path: string) {
  const before = fs.lstatSync(path, { bigint: true });
  trustedFile(before, path);
  const r = readRecord(path, before);
  return { id: r.file, hash: r.hash };
}
function trustedFile(s: fs.BigIntStats, path: string, maxLinks = 1n) {
  if (
    !s.isFile() ||
    s.nlink < 1n ||
    s.nlink > maxLinks ||
    s.uid !== BigInt(process.geteuid?.() ?? -1) ||
    (s.mode & 0o077n) !== 0n
  )
    refuse("전용 일반 파일 확인 실패", path);
  return identity(s);
}
function checkName(path: string, id: string, maxLinks = 1n) {
  const s = stat(path);
  if (!s || trustedFile(s, path, maxLinks) !== id) refuse("기록 교체", path);
  return s;
}
function held<T>(path: string, flags: number, fn: (fd: number, id: string) => T, maxLinks = 1n): T {
  const fd = fs.openSync(path, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  try {
    const id = trustedFile(fs.fstatSync(fd, { bigint: true }), path, maxLinks);
    checkName(path, id, maxLinks);
    return fn(fd, id);
  } finally {
    fs.closeSync(fd);
  }
}
function outer(path: string) {
  if (resolve(path) !== path || fs.realpathSync.native(path) !== path)
    refuse("정규화된 물리 상위 경로 미확인", path);
  return dirId(path);
}
function physicalTemp(parent: string) {
  if (resolve(parent) !== parent) refuse("현재 임시 상위 경로를 확인하지 못함", parent);
  // 현재 실행이 선택한 상위 경로만 해석한다. 과거 기록이 제시한 임의의 경로는 따라가지 않는다.
  return fs.realpathSync.native(parent);
}
function journal(project: string, control: string, id: string) {
  return join(
    project,
    ".adde-reclaim-" + control.slice(".adde-test-run-".length) + "." + id + ".log",
  );
}
function draftPath(file: string, draft: string) {
  return file + "." + draft + ".pending.log";
}
function empty(path: string) {
  const id = dirId(path);
  if (fs.readdirSync(path).length) refuse("예상한 빈 디렉터리에 항목이 있음", path);
  return id;
}

/** 이전 기록의 경로·종료를 잠금 아래에서 다시 대조한다. released를 발행한 사례만 계획에 들어간다. */
function prepare(
  scope: Scope,
  control: string,
  ownerId: string,
  result: Result,
): Omit<Plan, "self" | "draft"> | undefined {
  const p = join(scope.project, control);
  const finding = previous(scope.project, control, scope.current, false);
  if (!finding?.proof) refuse("작업본 소유 등록을 다시 확인하지 못함", p);
  const ownerPath = join(p, ownerFile),
    record = readRecord(ownerPath),
    data = JSON.parse(record.text);
  const controlId = dirId(p);
  const project = outer(scope.project);
  if (
    record.file !== ownerId ||
    data.version !== 2 ||
    data.project !== project ||
    data.file !== ownerId ||
    data.control !== controlId ||
    data.host !== hostname() ||
    data.lock !== "darwin-flock" ||
    controlId.split("-")[0] !== scope.current.control.identity.split("-")[0]
  )
    refuse("이전 실행 소유 증거 불일치", ownerPath);
  const plan: Omit<Plan, "self" | "draft"> = {
    version: 2,
    host: data.host,
    project,
    control,
    controlId,
    owner: { id: ownerId, hash: record.hash },
    finish: true,
    kept: result.kept,
    root: null,
    tickets: [],
  };
  const registered = finding.resources;
  if (registered.status === "none-registered") return plan;
  if (registered.status !== "registered") refuse("임시 루트 등록 미확인", p);
  const configured = scope.tempParent(),
    parent = physicalTemp(configured),
    root = join(parent, data.name);
  if (registered.root !== join(configured, data.name) && registered.root !== root)
    refuse("허용한 임시 상위 경로 밖의 등록", registered.root);
  const parentId = outer(parent);
  if (dirId(root) !== registered.identity) refuse("실행 루트 교체", root);
  const markerPath = join(root, data.marker);
  if (data.root !== registered.root) refuse("임시 위치 등록 교체", ownerPath);
  plan.root = {
    parent: parentId,
    name: data.name,
    id: registered.identity,
    marker: data.marker,
    markerId: empty(markerPath),
    requestedId: empty(join(p, "requested")),
    readyId: empty(join(p, "ready-" + registered.identity)),
  };
  const known = new Set<string>([data.marker]);
  for (const tag of registered.cases) {
    const [, name, id] = caseRecord.exec(tag)!;
    const ticket = join(root, name!);
    known.add(name!);
    try {
      if (dirId(ticket) !== id) refuse("사례 디렉터리 교체", ticket);
      const tagId = empty(join(p, tag)),
        names = fs.readdirSync(ticket).sort();
      if (!names.includes("released")) {
        const children = names.filter((n) => child.test(n));
        refuse(
          children.length
            ? "사례 회수 및 자식·그룹·파이프 종료 미확인 (" + children.join(", ") + ")"
            : "사례 회수 미확인",
          ticket,
        );
      }
      const leaves = names.map((n) => {
        if (!leaf.test(n)) refuse("등록되지 않은 사례 항목", join(ticket, n));
        return { name: n, id: empty(join(ticket, n)) };
      });
      plan.tickets.push({ tag, tagId, leaves });
    } catch (error) {
      result.kept.push({ path: ticket, reason: message(error) });
    }
  }
  for (const name of fs.readdirSync(root))
    if (!known.has(name))
      result.kept.push({ path: join(root, name), reason: "등록되지 않은 루트 항목" });
  plan.finish = !result.kept.length;
  return plan.finish || plan.tickets.length ? plan : undefined;
}

interface Ref {
  path: string;
  id: string;
  parent?: Ref;
  hash?: string;
}
export type ReclaimIO = {
  identity(path: string, file: boolean): string | undefined;
  hash(path: string): string;
  names(path: string): string[];
  remove(path: string, file: boolean): void;
};
const disk: ReclaimIO = {
  identity(path, file) {
    const s = stat(path);
    if (!s) return;
    if (file ? !s.isFile() || s.nlink !== 1n : !s.isDirectory()) refuse("경로 형태 교체", path);
    return identity(s);
  },
  hash: (path) => stampFile(path).hash,
  names: (path) => fs.readdirSync(path),
  remove(path, file) {
    if (file) fs.unlinkSync(path);
    else fs.rmdirSync(path);
  },
};
function present(ref: Ref, io: ReclaimIO): boolean {
  if (ref.parent && !present(ref.parent, io)) return false;
  const id = io.identity(ref.path, ref.hash !== undefined);
  if (id === undefined && ref.parent) return false;
  if (id !== ref.id || (ref.hash !== undefined && io.hash(ref.path) !== ref.hash))
    refuse("경로 또는 기록 내용 교체", ref.path);
  return true;
}
function sub(parent: Ref, name: string, id: string, hash?: string): Ref {
  return hash === undefined
    ? { parent, path: join(parent.path, name), id }
    : { parent, path: join(parent.path, name), id, hash };
}
function steps(scope: Scope, plan: Plan) {
  const project = { path: scope.project, id: plan.project },
    control = sub(project, plan.control, plan.controlId);
  const owner = sub(control, ownerFile, plan.owner.id, plan.owner.hash);
  const items: Ref[] = [],
    guards: Ref[] = [];
  if (plan.root) {
    const r = plan.root,
      parent = { path: physicalTemp(scope.tempParent()), id: r.parent };
    if (outer(parent.path) !== parent.id) refuse("임시 상위 디렉터리 교체", parent.path);
    const root = sub(parent, r.name, r.id);
    guards.push(
      sub(root, r.marker, r.markerId),
      sub(control, "ready-" + r.id, r.readyId),
      sub(control, "requested", r.requestedId),
    );
    for (const ticket of plan.tickets) {
      const [, name, id] = caseRecord.exec(ticket.tag)!;
      const dir = sub(root, name!, id!);
      for (const entry of ticket.leaves) items.push(sub(dir, entry.name, entry.id));
      items.push(dir, sub(control, ticket.tag, ticket.tagId));
    }
    if (plan.finish)
      items.push(
        sub(root, r.marker, r.markerId),
        root,
        sub(control, "ready-" + r.id, r.readyId),
        sub(control, "requested", r.requestedId),
      );
  }
  if (plan.finish) items.push(owner, control);
  return { owner, items, guards };
}

/** 이미 없어진 항목을 기록하고, 남은 빈 폴더와 검증된 소유 기록만 회수한다. */
export function applyReleasedSteps(items: Ref[], result: Result, io: ReclaimIO = disk) {
  const allowed = new Map<string, Set<string>>();
  const missing = new Set<string>();
  for (const item of items) {
    if (!item.parent) refuse("상위 경로가 없는 회수 항목", item.path);
    const names = allowed.get(item.parent.path) ?? new Set<string>();
    names.add(basename(item.path));
    allowed.set(item.parent.path, names);
  }
  let seenPresent = false;
  for (const item of items) {
    if (!present(item, io)) {
      if (seenPresent) refuse("회수 순서 밖에서 사라진 항목", item.path);
      result.alreadyAbsent.push(item.path);
      missing.add(item.path);
    } else {
      seenPresent = true;
      if (item.hash === undefined) {
        const extra = io.names(item.path).find((name) => !allowed.get(item.path)?.has(name));
        if (extra !== undefined) refuse("계획 밖의 항목 보존", join(item.path, extra));
      }
    }
  }
  for (const item of items) {
    if (!present(item, io)) {
      if (!missing.has(item.path)) result.alreadyAbsent.push(item.path);
    } else {
      if (missing.has(item.path)) refuse("없던 회수 경로가 다시 나타남", item.path);
      if (
        basename(item.path) === ownerFile &&
        io.names(dirname(item.path)).some((name) => name !== ownerFile)
      )
        refuse("소유 기록과 함께 남은 제어 항목 보존", item.path);
      io.remove(item.path, item.hash !== undefined);
      result.removed.push(item.path);
    }
  }
}

function verifyPlan(scope: Scope, file: string, self: string, data: unknown) {
  const p = receipt.parse(data);
  if (
    p.self !== self ||
    p.host !== hostname() ||
    p.project !== outer(scope.project) ||
    p.controlId.split("-")[0] !== scope.current.control.identity.split("-")[0] ||
    p.control === basename(scope.current.control.path) ||
    journal(scope.project, p.control, p.controlId) !== file ||
    (!p.root && (!p.finish || p.tickets.length > 0)) ||
    (!p.finish && !p.tickets.length)
  )
    refuse("회수 계획의 소유 범위 불일치", file);
  const seen = new Set<string>();
  for (const t of p.tickets) {
    const name = caseRecord.exec(t.tag)![1]!;
    if (
      seen.has(name) ||
      !t.leaves.some((e) => e.name === "released") ||
      new Set(t.leaves.map((e) => e.name)).size !== t.leaves.length
    )
      refuse("사례 회수 근거가 불완전함", file);
    seen.add(name);
  }
  return p;
}
function retireDraft(file: string, plan: Plan, ownerPresent: boolean) {
  const published = checkName(file, plan.self, 2n);
  if (published.nlink === 1n) return;
  const draft = draftPath(file, plan.draft);
  if (!ownerPresent || checkName(draft, plan.self, 2n).nlink !== 2n)
    refuse("게시 중인 회수 계획의 임시 링크 미확인", draft);
  fs.unlinkSync(draft);
  checkName(file, plan.self);
}
function finish(scope: Scope, file: string, plan: Plan, result: Result, originalHeld: boolean) {
  const { owner, items, guards } = steps(scope, plan);
  if (!originalHeld)
    for (const note of plan.kept)
      result.kept.push({ path: note.path, reason: "회수 계획 작성 때 보존: " + note.reason });
  function remove(ownerPresent: boolean) {
    retireDraft(file, plan, ownerPresent);
    if (!plan.finish && guards.some((ref) => !present(ref, disk)))
      refuse("남겨 둘 실행 등록이 사라짐", file);
    applyReleasedSteps(items, result);
    checkName(file, plan.self);
    // 이 출력 전에 중단되면 계획 파일이 남아 다음 조회가 이미 없어진 항목도 설명한다.
    console.warn("이전 시험 회수 결과 " + runDiagnostic({ receipt: basename(file), ...result }));
    checkName(file, plan.self);
    fs.unlinkSync(file);
    result.receipt = basename(file);
  }
  if (originalHeld) {
    if (!present(owner, disk)) refuse("소유 기록 교체", owner.path);
    return remove(true);
  }
  if (present(owner, disk)) {
    return held(owner.path, readFlags | shared, (_fd, id) => {
      if (id !== owner.id || !present(owner, disk)) refuse("재개 중 소유 기록 교체", owner.path);
      const r = JSON.parse(readRecord(owner.path).text);
      if (
        r.version !== 2 ||
        r.project !== plan.project ||
        r.host !== plan.host ||
        r.lock !== "darwin-flock" ||
        r.file !== id ||
        r.control !== plan.controlId ||
        (plan.root && (plan.root.name !== r.name || plan.root.marker !== r.marker))
      )
        refuse("재개 중 실행 기록 불일치", owner.path);
      remove(true);
    });
  }
  // 원 소유 파일은 최종 두 단계에서만 없어질 수 있다. 나머지가 있으면 증거를 보존한다.
  if (!plan.finish || items.slice(0, -2).some((ref) => present(ref, disk)))
    refuse("다른 자원보다 소유 기록이 먼저 사라짐", owner.path);
  remove(false);
}

function resume(scope: Scope, file: string, result: Result) {
  const before = stat(file);
  if (!before) {
    result.alreadyAbsent.push(file);
    return;
  }
  const expected = trustedFile(before, file, 2n);
  held(
    file,
    readFlags | exclusive,
    (fd, id) => {
      if (id !== expected) refuse("회수 계획 파일 교체", file);
      const { size } = fs.fstatSync(fd);
      if (!size || size > limit) refuse("불완전한 회수 계획", file);
      const bytes = Buffer.alloc(size);
      if (fs.readSync(fd, bytes, 0, size, 0) !== size) refuse("불완전한 회수 계획", file);
      const plan = verifyPlan(scope, file, id, JSON.parse(bytes.toString("utf8")));
      finish(scope, file, plan, result, false);
    },
    2n,
  );
}

function first(scope: Scope, finding: Finding, result: Result) {
  const control = join(scope.project, finding.control);
  const file = journal(scope.project, finding.control, dirId(control)),
    owner = join(control, ownerFile);
  const before = stat(owner);
  if (!before) refuse("이전 소유 기록 부재", owner);
  const expected = trustedFile(before, owner);
  if (finding.proof?.control !== dirId(control) || finding.proof.file !== expected)
    refuse("시작 조회 이후 실행 기록이 교체됨", control);
  // 원 실행의 배타 잠금을 배제하고, 게시 경로 선점으로 회수자를 하나로 제한한다.
  held(owner, readFlags | shared, (_fd, id) => {
    if (id !== expected) refuse("소유 기록 교체", owner);
    const plan = prepare(scope, finding.control, id, result);
    if (!plan) return;
    if (plan.owner.hash !== finding.proof?.hash) refuse("조회 뒤 소유 기록 내용 변경", owner);
    const draft = randomUUID();
    const pending = draftPath(file, draft);
    held(
      pending,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | exclusive,
      (fd, self) => {
        let data: Plan;
        try {
          data = verifyPlan(scope, file, self, { ...plan, self, draft });
          const refs = steps(scope, data);
          if (
            !present(refs.owner, disk) ||
            [...refs.guards, ...refs.items].some((ref) => !present(ref, disk))
          )
            refuse("계획 게시 전에 변경된 이전 자원", control);
          const bytes = JSON.stringify(data);
          if (Buffer.byteLength(bytes) > limit) refuse("회수 계획 크기 한도 초과", file);
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
          checkName(pending, self);
          // 완전한 파일만 게시한다. 다른 회수자가 먼저 게시했다면 그 계획을 보존한다.
          fs.linkSync(pending, file);
        } catch (error) {
          // 게시 전에는 이전 자원에 변경이 없다. 이 호출이 wx로 만든 임시 파일만 되돌린다.
          checkName(pending, self);
          fs.unlinkSync(pending);
          throw error;
        }
        finish(scope, file, data, result, true);
      },
    );
  });
}

export function reclaimPriorRuns(scope: Scope, findings: Finding[], names: string[]): Result[] {
  const results: Result[] = [],
    attempted = new Set<string>();
  function attempt(control: string, path: string, action: (r: Result) => void) {
    const result: Result = { control, removed: [], alreadyAbsent: [], kept: [] };
    results.push(result);
    try {
      action(result);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      result.kept.push({
        path,
        reason:
          code === "EAGAIN" || code === "EWOULDBLOCK"
            ? "다른 실행이 잠금을 보유함"
            : code === "EEXIST"
              ? "같은 회수 기록이 먼저 생겨 다음 조회에서 확인함"
              : message(err),
      });
    }
  }
  for (const name of names) {
    const match = receiptName.exec(name);
    if (!match) continue;
    const control = ".adde-test-run-" + match[1],
      file = join(scope.project, name);
    attempted.add(name);
    attempt(control, file, (r) => {
      if (
        !scope.supported ||
        process.platform !== "darwin" ||
        control === basename(scope.current.control.path)
      )
        refuse("회수 잠금 또는 이전 실행 미확인", file);
      resume(scope, file, r);
    });
  }
  for (const name of names) {
    const match = pendingName.exec(name);
    if (!match || attempted.has(match[1]!)) continue;
    const control = ".adde-test-run-" + receiptName.exec(match[1]!)![1];
    const path = join(scope.project, name);
    attempt(control, path, () => refuse("게시되지 않은 회수 계획 보존", path));
  }
  for (const f of findings) {
    if (f.proof && attempted.has(basename(journal(scope.project, f.control, f.proof.control))))
      continue;
    if (!f.proof && results.some((r) => r.control === f.control && r.receipt)) continue;
    const path = join(scope.project, f.control);
    attempt(f.control, path, (r) => {
      if (
        !controlName.test(f.control) ||
        f.control === basename(scope.current.control.path) ||
        !scope.supported ||
        process.platform !== "darwin" ||
        f.ownership !== "registered" ||
        f.execution !== "ended" ||
        !f.proof
      ) {
        r.kept.push({ path, reason: f.reason });
        return;
      }
      first(scope, f, r);
    });
  }
  return results;
}
