import { afterEach, expect, inject, it, vi, type TestContext } from "vitest";
import { makeTestHome } from "./owned-test-home.js";
import { openRunCaseSync, type RunCase } from "./run-ownership.js";

vi.mock(import("./run-ownership.js"), async (load) => ({
  ...(await load()),
  openRunCaseSync: vi.fn(),
}));

function caseFolder(root: string) {
  return {
    root,
    createBaseAndVault: vi.fn(),
    reserve: vi.fn<RunCase["reserve"]>(),
    removeAfterClose: vi.fn(),
  } satisfies RunCase;
}

afterEach(() => {
  vi.mocked(openRunCaseSync).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("CLI 홈을 회수한 뒤 원래 환경과 대역을 복원하고 중복 회수는 생략한다", (ctx) => {
  vi.stubEnv("ADDE_HOME", "/memory/original");
  const homes = makeTestHome({ setAddeHome: true });
  const owner = caseFolder("/memory/first/resources");
  vi.mocked(openRunCaseSync).mockReturnValue(owner);
  const output = { read: () => "원래 출력" };
  vi.spyOn(output, "read").mockReturnValue("대역");
  expect(homes.open(ctx)).toBe(owner.root);
  expect(openRunCaseSync).toHaveBeenCalledExactlyOnceWith(inject("addeOwnedRun"));
  expect(() => homes.open(ctx)).toThrow("이미 임시 홈");
  owner.removeAfterClose.mockImplementation(() => {
    expect(process.env.ADDE_HOME).toBe(owner.root + "/adde");
    expect(output.read()).toBe("대역");
  });
  homes.cleanup(ctx);
  expect(process.env.ADDE_HOME).toBe("/memory/original");
  expect(output.read()).toBe("원래 출력");
  homes.cleanup(ctx);
  expect(owner.removeAfterClose).toHaveBeenCalledOnce();
});

it("새 사례의 등록이 실패해도 앞 사례의 홈과 launchd 시험의 환경을 보존한다", (ctx) => {
  vi.stubEnv("ADDE_HOME", "/memory/original");
  const homes = makeTestHome();
  const previous = caseFolder("/memory/previous/resources");
  const failure = new Error("사례 등록 실패");
  vi.mocked(openRunCaseSync)
    .mockReturnValueOnce(previous)
    .mockImplementationOnce(() => {
      throw failure;
    });
  expect(homes.open(ctx)).toBe(previous.root);
  expect(process.env.ADDE_HOME).toBe("/memory/original");
  const next = Object.create(ctx) as TestContext;
  expect(() => homes.open(next)).toThrow(failure);
  homes.cleanup(next);
  expect(previous.removeAfterClose).not.toHaveBeenCalled();
  homes.cleanup(ctx);
  expect(previous.removeAfterClose).toHaveBeenCalledOnce();
});

it("회수 오류를 전달해도 환경과 대역을 복원하고 그 사례만 다시 회수한다", (ctx) => {
  vi.stubEnv("ADDE_HOME", undefined);
  const homes = makeTestHome({ setAddeHome: true });
  const first = caseFolder("/memory/first/resources");
  const second = caseFolder("/memory/second/resources");
  vi.mocked(openRunCaseSync).mockReturnValueOnce(first).mockReturnValueOnce(second);
  const other = Object.create(ctx) as TestContext;
  homes.open(ctx);
  const output = { read: () => "원래 출력" };
  vi.spyOn(output, "read").mockReturnValue("대역");
  const failure = new Error("사례 홈 교체");
  first.removeAfterClose.mockImplementationOnce(() => {
    throw failure;
  });
  expect(() => homes.cleanup(ctx)).toThrow(failure);
  expect(process.env.ADDE_HOME).toBeUndefined();
  expect(output.read()).toBe("원래 출력");
  homes.open(other);
  vi.spyOn(output, "read").mockReturnValue("다음 사례의 대역");
  homes.cleanup(ctx);
  homes.cleanup(ctx);
  expect(first.removeAfterClose).toHaveBeenCalledTimes(2);
  expect(second.removeAfterClose).not.toHaveBeenCalled();
  expect(process.env.ADDE_HOME).toBe(second.root + "/adde");
  expect(output.read()).toBe("다음 사례의 대역");
  homes.cleanup(other);
  expect(second.removeAfterClose).toHaveBeenCalledOnce();
  expect(process.env.ADDE_HOME).toBeUndefined();
  expect(output.read()).toBe("원래 출력");
});
