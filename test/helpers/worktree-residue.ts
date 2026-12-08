import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";

function readUntracked(root: string): Buffer {
  return execFileSync(
    "git",
    ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity },
  );
}

function snapshot(read: () => Buffer, phase: string, errors: unknown[]): Set<string> | undefined {
  try {
    // latin1은 파일명 바이트를 일대일로 보존한다. 사람이 읽을 때만 UTF-8로 해석한다.
    const names = read().toString("latin1").split("\0");
    if (names.pop() !== "" || names.includes(""))
      throw new Error("Git의 NUL 구분 파일 목록이 완전하지 않습니다.");
    return new Set(names);
  } catch (cause) {
    errors.push(new Error(`작업 트리 미추적 경로를 조회하지 못했습니다 (${phase}).`, { cause }));
  }
}

function displayPath(name: string): string {
  const bytes = Buffer.from(name, "latin1");
  if (!isUtf8(bytes)) return `hex[${bytes.toString("hex")}]`;
  return JSON.stringify(bytes.toString("utf8")).replace(
    /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function observeWorktree(root: string, list = readUntracked) {
  const read = () => list(root);
  const initialErrors: unknown[] = [];
  const before = snapshot(read, "실행 전", initialErrors);
  return (cleanup: () => void) => {
    const errors = [...initialErrors];
    try {
      cleanup();
    } catch (error) {
      errors.unshift(error);
    }
    const after = snapshot(read, "자원 정리 후", errors);
    if (before && after) {
      const added = [...after].filter((name) => !before.has(name)).sort();
      if (added.length)
        console.warn(
          `작업 트리에 새로 남은 미추적 경로 ${added.length}개 (출처 미확인, 보존)\n` +
            added.map(displayPath).join("\n"),
        );
    }
    if (!errors.length) return;
    // Vitest 4.1.9는 전역 teardown 오류를 출력하고 close()를 정상 완료할 수 있다.
    if (!Number(process.exitCode ?? 0)) process.exitCode = 1;
    if (errors.length > 1)
      throw new AggregateError(errors, "시험 종료 중 발생한 오류", { cause: errors[0] });
    throw errors[0];
  };
}
