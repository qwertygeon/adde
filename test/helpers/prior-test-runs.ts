import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import type { Run } from "./run-ownership.js";
import { reclaimPriorRuns } from "./reclaim-released-runs.js";
import { controlName, previous, runDiagnostic, type Finding } from "./test-run-registry.js";

export {
  caseRecord,
  identity,
  ownerFile,
  readRegisteredRunRoot,
  registerRunOwner,
} from "./test-run-registry.js";

export function reportPriorRuns(root: string, current: Run, supported: boolean) {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch (error) {
    console.warn("이전 시험 실행의 제어 목록을 조회하지 못했습니다.", error);
    return [];
  }
  const findings: Finding[] = [];
  for (const control of names) {
    if (!controlName.test(control) || control === basename(current.control.path)) continue;
    const finding = previous(root, control, current, supported);
    if (!finding) continue;
    findings.push(finding);
    const diagnostic = { ...finding };
    delete diagnostic.proof;
    console.warn("이전 Vitest globalSetup의 등록 및 종료 판정 " + runDiagnostic(diagnostic));
  }
  for (const result of reclaimPriorRuns(
    { project: root, current, supported, tempParent: tmpdir },
    findings,
    names,
  )) {
    if (!result.receipt && (result.kept.length || result.alreadyAbsent.length)) {
      console.warn("이전 시험 자원 보존 " + runDiagnostic(result));
    }
  }
  return findings;
}
