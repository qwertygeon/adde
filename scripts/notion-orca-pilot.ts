import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MemoryNotion, type PilotPage, type Submission } from "../src/pilot/notion-orca/notion.js";
import { MemoryOrca } from "../src/pilot/notion-orca/orca.js";
import { NotionOrcaPilot } from "../src/pilot/notion-orca/pilot.js";

console.log("오프라인 시연 · Notion 제출함과 Orca 워커는 프로세스 안의 메모리 대역입니다.");
const workspace = {
  id: "example-files",
  guide: readFileSync(new URL("../examples/notion-orca/안내서.md", import.meta.url), "utf8"),
  help: readFileSync(new URL("../examples/notion-orca/help.txt", import.meta.url), "utf8"),
};
const notion = new MemoryNotion();
const orca = new MemoryOrca(workspace);
const project = {
  id: "pilot",
  inboxId: "inbox",
  workSourceId: "work-pages",
  allowedUsers: ["reader"],
  requiresPlanApproval: false,
  workspace,
};
const pilot = new NotionOrcaPilot(project, notion, orca);
const page: PilotPage = {
  id: "guide-check",
  dataSourceId: "work-pages",
  projectId: "pilot",
  title: "사용 안내서의 명령 예시 확인",
  instruction: {
    version: 1,
    goal: "안내서의 예시와 저장된 도움말을 비교해 주세요.",
    constraints: "안내서.md와 help.txt만 읽으세요.",
    completion: "두 파일의 행과 수정 제안을 보여 주세요.",
  },
  feedback: "다음에도 두 파일의 줄 번호를 보고 싶습니다.",
  resultBlock: { id: "guide-check-result", text: "" },
};
const row: Submission = {
  id: "submission-1",
  dataSourceId: "inbox",
  kind: "run",
  status: "submitted",
  pageIds: [page.id],
  author: { kind: "person", id: "reader" },
  submittedAt: new Date().toISOString(),
};
notion.putPage(page);
pilot.poll();
pilot.poll();
console.log(`빈 조회 2회 · 업무 ${pilot.workCount}건 · 배정 ${orca.startCalls}건`);

notion.putSubmission(row);
pilot.poll();
page.instruction = { ...page.instruction, version: 2, goal: "접수 뒤 편집한 목표입니다." };
notion.putPage(page);
pilot.poll();
notion.putSubmission({ ...row, id: "submission-2" });
pilot.poll();
const work = pilot.workForSubmission(row.id);
assert.ok(work?.attempt?.receipt);
assert.equal(pilot.workForSubmission("submission-2")?.id, work.id);
console.log(
  `재조회와 이중 제출 · 제출 ${work.submissions.length}행 → 업무 ${pilot.workCount}건 · 배정 ${orca.startCalls}건`,
);
console.log(
  `페이지 ${work.target.pageId} · ${work.submissions.map((s) => s.rowId).join(", ")} · 접수 ${work.submissions[0]?.receivedAt}`,
);
console.log(`ADDE 업무 ${work.id} · 시도 ${work.attempt.binding.attemptId}`);
const { runId, taskId, dispatchId } = work.attempt.receipt;
console.log(`Orca run ${runId} · task ${taskId} · dispatch ${dispatchId}`);
const report = orca.report(work.attempt.binding.dispatchKey);
assert.ok(report, "두 예제 파일에서 비교할 명령을 한 곳씩 찾을 수 있어야 합니다.");
assert.equal(
  pilot.receiveReport({ ...report, binding: { ...report.binding, attemptId: "other-attempt" } }),
  false,
);
console.log(`다른 시도의 보고 · 수락 ${pilot.acceptedCount}건 · 게시 ${notion.publicationCount}건`);
assert.ok(pilot.receiveReport(report));
assert.equal(pilot.receiveReport(report), false);
const published = notion.readPage(page.id);
assert.ok(published);
assert.deepEqual(published.instruction, page.instruction);
assert.equal(published.feedback, page.feedback);
console.log(
  `접수한 지시 버전 ${work.instruction.version} · 현재 페이지의 지시 버전 ${published.instruction.version}`,
);
console.log(`같은 보고 2회 · 수락 ${pilot.acceptedCount}건 · 게시 ${notion.publicationCount}건`);
console.log(
  `\n${published.title} / 결과 (${published.resultBlock.id})\n${published.resultBlock.text}`,
);
