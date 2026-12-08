import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "vitest";
import { projectPaths } from "../../src/shared/paths.js";
import { installAddeHomeGuard } from "./adde-home-guard.js";
import { cleanupV2TmpRoots, makeV2TmpRoots } from "./v2-fixtures.js";

type Supervisor = Pick<
  typeof import("../../src/core/supervisor.js"),
  "supervisorUp" | "supervisorDown"
>;

/** 빈 프로젝트 하나의 설정과 vault를 기동·종료에 사용한 뒤 함께 회수한다. */
export function openEmptySupervisorProject(
  onTestFinished: TestContext["onTestFinished"],
  prefix: string,
) {
  const roots = makeV2TmpRoots(prefix);
  const home = installAddeHomeGuard(() => roots.base);
  let stop: (() => Promise<void>) | undefined;
  onTestFinished(async () => {
    try {
      await stop?.();
    } finally {
      home.after();
    }
    cleanupV2TmpRoots(roots);
  });
  home.before();

  return {
    ...roots,
    startSupervisor(supervisor: Supervisor, proj: string) {
      if (stop) throw new Error("이 시험 사례의 supervisor가 이미 등록되었습니다.");
      let alreadyRunning = false;
      const started = supervisor.supervisorUp(proj).then((result) => {
        if (result.message === `이미 기동 중입니다: ${proj}`) {
          alreadyRunning = true;
          throw new Error(result.message);
        }
        return result;
      });
      stop = async () => {
        // 중복 응답은 원 소유자에게 종료를 맡긴다. 부팅 보고 실패 전에 등록된 자기 조립은 종료한다.
        await started.catch(() => {});
        if (alreadyRunning) return;
        const stopped = await supervisor.supervisorDown(proj);
        if (stopped.message !== `종료 완료: ${proj}`)
          throw new Error(`시험 supervisor 종료를 확인할 수 없습니다: ${stopped.message}`);
        const marker = join(projectPaths(roots.base, proj).controlDir, "daemon.json");
        if (lstatSync(marker, { throwIfNoEntry: false }))
          throw new Error(`종료 후 제어 마커가 남아 시험 폴더를 보존합니다: ${marker}`);
      };
      return started;
    },
  };
}
