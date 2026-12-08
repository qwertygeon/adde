import { join } from "node:path";
import { inject, vi, type TestContext } from "vitest";
import { openRunCaseSync, type RunCase } from "./run-ownership.js";

interface CaseHome {
  owner?: RunCase;
  restorePending: boolean;
}

export function makeTestHome({ setAddeHome = false } = {}) {
  const originalHome = setAddeHome ? process.env.ADDE_HOME : undefined;
  const homes = new WeakMap<TestContext, CaseHome>();

  return {
    open(ctx: TestContext): string {
      if (homes.has(ctx)) throw new Error("이 시험 사례에는 이미 임시 홈이 있습니다.");
      const home: CaseHome = { restorePending: true };
      homes.set(ctx, home);
      home.owner = openRunCaseSync(inject("addeOwnedRun"));
      if (setAddeHome) process.env.ADDE_HOME = join(home.owner.root, "adde");
      return home.owner.root;
    },
    cleanup(ctx: TestContext): void {
      const home = homes.get(ctx);
      if (!home) return;
      try {
        home.owner?.removeAfterClose();
        homes.delete(ctx);
      } finally {
        // 경로 회수를 재시도할 때 다음 사례의 환경이나 대역을 되돌리지 않는다.
        if (home.restorePending) {
          home.restorePending = false;
          if (setAddeHome) {
            if (originalHome === undefined) delete process.env.ADDE_HOME;
            else process.env.ADDE_HOME = originalHome;
          }
          vi.restoreAllMocks();
        }
      }
    },
  };
}
