import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { observeWorktree } from "./worktree-residue.js";

const root = "/synthetic/worktree";
let initialExitCode: typeof process.exitCode;

beforeEach(() => {
  initialExitCode = process.exitCode;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  process.exitCode = initialExitCode;
  vi.restoreAllMocks();
});

function thrown(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("예상한 종료 오류가 전달되지 않았습니다.");
}

it("같은 작업 트리를 정리 전후로 읽고 새 이름만 출처 미확인으로 한 줄씩 표시한다", () => {
  const git = vi
    .fn<(cwd: string) => Buffer>()
    .mockReturnValueOnce(Buffer.from("기존\0사라짐\0"))
    .mockReturnValueOnce(Buffer.from("기존\0공백 이름 \0두\n줄\t\u001b\u0085\u2028\0"));
  const finish = observeWorktree(root, git);
  finish(() => expect(git.mock.calls).toEqual([[root]]));
  expect(git.mock.calls).toEqual([[root], [root]]);
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(
    '작업 트리에 새로 남은 미추적 경로 2개 (출처 미확인, 보존)\n"공백 이름 "\n"두\\n줄\\t\\u001b\\u0085\\u2028"',
  );
  expect(process.exitCode).toBe(initialExitCode);
});

it("겹친 실행이 각자의 시작 목록을 쓰고 이미 있거나 사라진 이름은 보고하지 않는다", () => {
  const git = vi
    .fn()
    .mockReturnValueOnce(Buffer.from("old\0"))
    .mockReturnValueOnce(Buffer.from("old\0new\0"))
    .mockReturnValueOnce(Buffer.from("new\0"))
    .mockReturnValueOnce(Buffer.from("new\0"));
  const first = observeWorktree(root, git);
  const second = observeWorktree(root, git);
  second(() => {});
  expect(console.warn).not.toHaveBeenCalled();
  first(() => {});
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(
    '작업 트리에 새로 남은 미추적 경로 1개 (출처 미확인, 보존)\n"new"',
  );
});

it("UTF-8로 해석할 수 없는 서로 다른 경로 바이트도 구별한다", () => {
  const git = vi
    .fn()
    .mockReturnValueOnce(Buffer.from([0xff, 0]))
    .mockReturnValueOnce(Buffer.from([0xff, 0, 0xfe, 0]));
  observeWorktree(root, git)(() => {});
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(
    "작업 트리에 새로 남은 미추적 경로 1개 (출처 미확인, 보존)\nhex[fe]",
  );
});

it("시작 조회 실패 뒤에도 정리와 끝 조회를 수행하고 원인을 전한다", () => {
  const cause = new Error("git unavailable");
  const git = vi
    .fn()
    .mockImplementationOnce(() => {
      throw cause;
    })
    .mockReturnValueOnce(Buffer.from("출처를 비교할 수 없음\0"));
  const cleanup = vi.fn();
  const finish = observeWorktree(root, git);
  process.exitCode = 0;
  const error = thrown(() => finish(cleanup));
  assert.instanceOf(error, Error);
  expect(error.cause).toBe(cause);
  expect(error.message).toContain("실행 전");
  expect(cleanup).toHaveBeenCalledOnce();
  expect(git).toHaveBeenCalledTimes(2);
  expect(console.warn).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it("끝 조회가 불완전하면 빈 목록으로 판정하지 않고 기존 시험의 실패 코드도 보존한다", () => {
  const git = vi
    .fn()
    .mockReturnValueOnce(Buffer.alloc(0))
    .mockReturnValueOnce(Buffer.from("partial"));
  const finish = observeWorktree(root, git);
  process.exitCode = 7;
  const error = thrown(() => finish(() => {}));
  assert.instanceOf(error, Error);
  expect(error.message).toContain("자원 정리 후");
  expect(error.cause).toBeInstanceOf(Error);
  expect(console.warn).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(7);
});

it("회수와 끝 조회가 함께 실패하면 회수 오류와 조회 원인을 순서대로 전한다", () => {
  const cleanupError = new Error("owned cleanup");
  const queryError = new Error("git exit 128");
  const git = vi
    .fn()
    .mockReturnValueOnce(Buffer.alloc(0))
    .mockImplementationOnce(() => {
      throw queryError;
    });
  const finish = observeWorktree(root, git);
  const error = thrown(() =>
    finish(() => {
      throw cleanupError;
    }),
  );
  assert.instanceOf(error, AggregateError);
  expect(error.cause).toBe(cleanupError);
  expect(error.errors).toHaveLength(2);
  expect(error.errors[0]).toBe(cleanupError);
  expect(error.errors[1].cause).toBe(queryError);
  expect(git).toHaveBeenCalledTimes(2);
  expect(console.warn).not.toHaveBeenCalled();
});

it("회수만 실패해도 끝 조회에서 발견한 이름을 알리고 원래 오류 객체를 전한다", () => {
  const cleanupError = new Error("owned cleanup");
  const git = vi
    .fn()
    .mockReturnValueOnce(Buffer.alloc(0))
    .mockReturnValueOnce(Buffer.from("other\0"));
  const finish = observeWorktree(root, git);
  expect(
    thrown(() =>
      finish(() => {
        throw cleanupError;
      }),
    ),
  ).toBe(cleanupError);
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(
    '작업 트리에 새로 남은 미추적 경로 1개 (출처 미확인, 보존)\n"other"',
  );
});
