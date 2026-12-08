import { describe, expect, it } from "vitest";
import { compareTempCalls, findTempCalls, testSourcePaths } from "./direct-temp-calls.js";
import baseline from "./fixtures/direct-temp-calls.json" with { type: "json" };

describe("A49a 임시 폴더 직접 생성", () => {
  it("새 Node 호출의 위치와 이식 후 지울 예외를 보고한다", () => {
    const calls = findTempCalls(testSourcePaths());
    // 이식할 때 legacy에서 그 호출만 지운다. 실행별 소유 경로와 저장소 제어 경로는 별도로 대조한다.
    expect(
      compareTempCalls(calls, [baseline.legacy, baseline.runOwned, baseline.repository]),
    ).toEqual({
      added: [],
      removed: [],
    });
  });

  it("Node의 동기·콜백·Promise 호출과 대역·소유 도우미의 동명 호출을 구별한다", () => {
    const file = "test/static/sample-imports.ts";
    const source = `import fs, { mkdtempSync as allocate } from "node:fs";
import * as promises from "fs/promises";
import { vi } from "vitest";
function exampleOwner() { return { mkdtemp(prefix: string) { return prefix; } }; }
import { tmpdir } from "node:os";
async function native(prefix: string) {
  allocate(prefix);
  fs.mkdtemp(prefix, () => {});
  await promises.mkdtemp(prefix);
  const { mkdtemp: make } = await import("node:fs/promises");
  await make(prefix);
  await fs.promises.mkdtemp(prefix);
}
function doubles(allocate: (s: string) => string) {
  allocate(tmpdir());
  const { mkdtemp } = exampleOwner();
  mkdtemp(tmpdir());
  const fake = { mkdtempSync: (s: string) => s };
  fake.mkdtempSync(tmpdir());
  vi.spyOn(fs, "mkdtempSync").mockReturnValue("/memory");
  vi.mocked(fs.mkdtempSync).mockReturnValueOnce("/memory");
  const example = "fs.mkdtempSync(tmpdir())";
  // fs.mkdtempSync(tmpdir())
}`;
    const calls = findTempCalls([file], new Map([[file, source]]));
    expect(calls.map(({ line, site }) => [line, site])).toEqual([
      [7, "native | fs.mkdtempSync(prefix)"],
      [8, "native | fs.mkdtemp(prefix, () => { })"],
      [9, "native | fs/promises.mkdtemp(prefix)"],
      [11, "native | fs/promises.mkdtemp(prefix)"],
      [12, "native | fs/promises.mkdtemp(prefix)"],
    ]);
  });

  it("같은 파일·같은 인자의 추가 호출도 검출하며 완료된 이식의 예외만 줄인다", () => {
    const addedFile = "test/static/sample-added.ts";
    const migratedFile = "test/static/sample-migrated.ts";
    const original = `import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openFixturePair } from "../helpers/run-ownership.js";
export function setup(run: Parameters<typeof openFixturePair>[0]) {
  fs.mkdtempSync(join(tmpdir(), "old-"));
}
function underRun(run: { root: string }) { fs.mkdtempSync(join(run.root, "case-")); }`;
    const direct = '  fs.mkdtempSync(join(tmpdir(), "old-"));';
    const added =
      original.replace(direct, direct + "\n" + direct) +
      '\nfunction another() { fs.mkdtempSync(join(tmpdir(), "old-")); }';
    const migrated = original.replace(direct, '  openFixturePair(run, "old-");');
    const memory = new Map([
      [addedFile, added],
      [migratedFile, migrated],
    ]);
    const calls = findTempCalls([...memory.keys()], memory);
    const oldSite = 'setup | fs.mkdtempSync(join(tmpdir(), "old-"))';
    const registeredSite = 'underRun | fs.mkdtempSync(join(run.root, "case-"))';
    const registered = { [addedFile]: [registeredSite], [migratedFile]: [registeredSite] };
    const difference = compareTempCalls(calls, [
      { [addedFile]: [oldSite], [migratedFile]: [oldSite] },
      registered,
    ]);
    expect(difference).toEqual({
      added: [
        `${addedFile}:7:3 · ${oldSite}`,
        `${addedFile}:10:22 · another | fs.mkdtempSync(join(tmpdir(), "old-"))`,
      ],
      removed: [`${migratedFile} · ${oldSite}`],
    });
    expect(
      compareTempCalls(
        calls.filter(({ file }) => file === migratedFile),
        [{ [migratedFile]: [registeredSite] }],
      ),
    ).toEqual({ added: [], removed: [] });
  });

  it("소유 도우미의 같은 호출이 실행 루트에서 OS 임시 경로로 바뀌면 보고한다", () => {
    const file = "test/static/sample-owners.ts";
    const source = `import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
function caseFolder(run: { root: string }) {
  fs.mkdtempSync(join(tmpdir(), "case-"));
}
function control(project: { root: string }) {
  fs.mkdtempSync(join(project.root, ".control-"));
}`;
    const owned = 'caseFolder | fs.mkdtempSync(join(run.root, "case-"))';
    const control = 'control | fs.mkdtempSync(join(project.root, ".control-"))';
    const calls = findTempCalls([file], new Map([[file, source]]));
    expect(compareTempCalls(calls, [{ [file]: [owned] }, { [file]: [control] }])).toEqual({
      added: [`${file}:5:3 · caseFolder | fs.mkdtempSync(join(tmpdir(), "case-"))`],
      removed: [`${file} · ${owned}`],
    });
  });
});
