import { inject, type TestContext } from "vitest";
import { openRunCaseSync, type RunCase } from "./run-ownership.js";

/** 후속 준비가 실패해도 이 사례의 폴더를 회수하도록 생성 전에 종료 훅을 등록한다. */
export function openTestDirectory(onTestFinished: TestContext["onTestFinished"]): string {
  let owner: RunCase | null = null;
  onTestFinished(() => owner?.removeAfterClose());
  owner = openRunCaseSync(inject("addeOwnedRun"));
  return owner.root;
}
