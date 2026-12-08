import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { compareExample, renderComparison } from "../../src/pilot/notion-orca/comparison.js";
import {
  MemoryNotion,
  type NotionPort,
  type PilotPage,
  type Submission,
} from "../../src/pilot/notion-orca/notion.js";
import { MemoryOrca, type OrcaPort, type WorkerReport } from "../../src/pilot/notion-orca/orca.js";
import { NotionOrcaPilot, type PilotProject } from "../../src/pilot/notion-orca/pilot.js";

const workspace = {
  id: "example-files",
  guide: "# Guide\n\n목록 보기\n`demo show`\n",
  help: "도움말\ndemo list    항목 목록\n",
};
const project: PilotProject = {
  id: "example",
  inboxId: "inbox",
  workSourceId: "pages",
  allowedUsers: ["user"],
  requiresPlanApproval: false,
  workspace,
};
const acceptedAt = "2030-01-02T03:05:00Z";
const instruction = {
  version: 1,
  goal: "명령 비교",
  constraints: "읽기 전용",
  completion: "근거와 제안",
};
function page(id = "page"): PilotPage {
  return {
    id,
    dataSourceId: "pages",
    projectId: "example",
    title: "안내서 확인",
    instruction: { ...instruction },
    feedback: "사용자의 후기",
    resultBlock: { id: id + "-result", text: "실행 전" },
  };
}
function submission(id = "row", pageId = "page"): Submission {
  return {
    id,
    dataSourceId: "inbox",
    kind: "run",
    status: "submitted",
    pageIds: [pageId],
    author: { kind: "person", id: "user" },
    submittedAt: "2030-01-02T03:04:00Z",
  };
}
function setup(config: PilotProject = project) {
  const notion = new MemoryNotion();
  const orca = new MemoryOrca(workspace);
  const pilot = new NotionOrcaPilot(config, notion, orca, () => acceptedAt);
  notion.putPage(page());
  return { notion, orca, pilot };
}
function running() {
  const env = setup();
  env.notion.putSubmission(submission());
  env.pilot.poll();
  const work = env.pilot.workForSubmission("row");
  assert.ok(work?.attempt?.receipt);
  const report = env.orca.report(work.attempt.binding.dispatchKey);
  assert.ok(report);
  return { ...env, work, report };
}

describe("Notion intake and first-receipt snapshots", () => {
  it("creates zero work and starts zero workers across two empty polls", () => {
    const { notion, orca, pilot } = setup();
    pilot.poll();
    notion.putPage({ ...page(), feedback: "edited before submission" });
    pilot.poll();
    expect([
      pilot.workCount,
      orca.startCalls,
      pilot.acceptedCount,
      notion.publicationCount,
    ]).toEqual([0, 0, 0, 0]);
  });

  const invalidRows: [string, Partial<Submission>][] = [
    ["another inbox", { dataSourceId: "unregistered" }],
    ["a draft", { status: "draft" }],
    ["a processed row", { status: "processed" }],
    ["an answer", { kind: "answer" }],
    ["an empty ID", { id: "" }],
    ["no relation", { pageIds: [] }],
    ["an ambiguous relation", { pageIds: ["page", "other"] }],
    ["an unknown page", { pageIds: ["missing"] }],
    ["an unregistered person", { author: { kind: "person", id: "intruder" } }],
    ["an unconfirmed automation", { author: { kind: "automation", id: "user" } }],
    [
      "another row's confirmation",
      {
        author: { kind: "automation", id: "button" },
        confirmation: { submissionId: "other", author: { kind: "person", id: "user" } },
      },
    ],
    [
      "an automation confirming itself",
      {
        author: { kind: "automation", id: "button" },
        confirmation: { submissionId: "row", author: { kind: "automation", id: "user" } },
      },
    ],
    [
      "an unregistered confirmer",
      {
        author: { kind: "automation", id: "button" },
        confirmation: { submissionId: "row", author: { kind: "person", id: "other" } },
      },
    ],
    [
      "an unregistered person with somebody else's confirmation",
      {
        author: { kind: "person", id: "other" },
        confirmation: { submissionId: "row", author: { kind: "person", id: "user" } },
      },
    ],
  ];
  it.each(invalidRows)("rejects %s even if the query returns it", (_case, fields) => {
    const { notion, orca } = setup();
    const port: NotionPort = {
      submitted: () => [{ ...submission(), ...fields }],
      readPage: (id) => notion.readPage(id),
      writeResult: () => false,
    };
    const pilot = new NotionOrcaPilot(project, port, orca);
    pilot.poll();
    expect([pilot.workCount, orca.startCalls]).toEqual([0, 0]);
  });

  const invalidPages: [string, Partial<PilotPage>][] = [
    ["relation target", { id: "other" }],
    ["data source", { dataSourceId: "wrong" }],
    ["project", { projectId: "wrong" }],
    ["instruction version", { instruction: { ...instruction, version: 0 } }],
    ["completion criteria", { instruction: { ...instruction, completion: "" } }],
    ["result block", { resultBlock: { id: "", text: "" } }],
  ];
  it.each(invalidPages)("validates the page's %s before intake", (_case, fields) => {
    const orca = new MemoryOrca(workspace);
    const pilot = new NotionOrcaPilot(
      project,
      {
        submitted: () => [submission()],
        readPage: () => ({ ...page(), ...fields }),
        writeResult: () => false,
      },
      orca,
    );
    pilot.poll();
    expect([pilot.workCount, orca.startCalls]).toEqual([0, 0]);
  });

  it("accepts a later confirmation by the allowed person for that automation row only", () => {
    const { notion, orca, pilot } = setup();
    const row: Submission = { ...submission(), author: { kind: "automation", id: "button" } };
    notion.putSubmission(row);
    pilot.poll();
    expect(pilot.workCount).toBe(0);
    row.confirmation = { submissionId: row.id, author: { kind: "person", id: "user" } };
    notion.putSubmission(row);
    notion.putSubmission({ ...row, id: "second" });
    pilot.poll();
    expect(pilot.workForSubmission(row.id)?.submissions).toEqual([
      {
        rowId: row.id,
        inboxId: "inbox",
        authorId: "button",
        submittedBy: "user",
        submittedAt: row.submittedAt,
        receivedAt: acceptedAt,
      },
    ]);
    expect(pilot.workForSubmission("second")).toBeUndefined();
    expect(orca.startCalls).toBe(1);
  });

  it("freezes what the Mac first reads and links both valid row IDs to exactly one attempt", () => {
    const { notion, orca, pilot } = setup();
    const original = page();
    notion.putSubmission(submission());
    original.instruction = { ...instruction, goal: "edited before receipt", version: 5 };
    notion.putPage(original);
    pilot.poll();
    const first = pilot.workForSubmission("row");
    assert.ok(first?.attempt?.receipt);
    expect(first.instruction).toEqual(original.instruction);
    expect(first.attempt.binding.instructionVersion).toBe(5);
    expect(first.attempt.receipt).toEqual(orca.lookup(first.attempt.binding.dispatchKey));
    original.instruction = {
      version: 6,
      goal: "new goal",
      constraints: "new scope",
      completion: "new criteria",
    };
    notion.putPage(original);
    pilot.poll();
    notion.putSubmission(submission("second"));
    pilot.poll();
    const second = pilot.workForSubmission("second");
    expect(second?.id).toBe(first.id);
    expect(second?.attempt).toEqual(first.attempt);
    expect(second?.instruction).toEqual(first.instruction);
    expect(second?.submissions.map((s) => s.rowId)).toEqual(["row", "second"]);
    expect(pilot.workForSubmission("row")).toEqual(second);
    expect([pilot.workCount, orca.startCalls]).toEqual([1, 1]);
    first.instruction.goal = "mutated an inspection copy";
    expect(pilot.workForSubmission("row")?.instruction.goal).toBe("edited before receipt");
  });

  it("preserves the original row binding if its relation changes and validates new rows before linking", () => {
    const { notion, orca, pilot, work } = running();
    notion.putPage(page("other-page"));
    notion.putSubmission(submission("row", "other-page"));
    notion.putSubmission({ ...submission("second"), author: { kind: "person", id: "other" } });
    pilot.poll();
    expect(pilot.workForSubmission("row")?.target).toEqual(work.target);
    expect(pilot.workForSubmission("second")).toBeUndefined();
    expect([pilot.workCount, orca.startCalls]).toEqual([1, 1]);
  });
});

describe("attempt binding and result publication", () => {
  it("ignores a different attempt and accepts and publishes the matching evidence exactly once", () => {
    const { notion, orca, pilot, work, report } = running();
    const edited = page();
    edited.title = "새 제목";
    edited.feedback = "실행 중 작성한 후기";
    edited.instruction = { ...instruction, goal: "다음 요청", version: 2 };
    notion.putPage(edited);
    expect(
      pilot.receiveReport({ ...report, binding: { ...report.binding, attemptId: "other" } }),
    ).toBe(false);
    expect([pilot.acceptedCount, notion.publicationCount]).toEqual([0, 0]);
    expect(notion.readPage("page")).toEqual(edited);
    expect(report.evidence).toEqual({
      guide: { line: 4, command: "demo show" },
      help: { line: 2, command: "demo list" },
    });
    expect(pilot.receiveReport(report)).toBe(true);
    expect(pilot.receiveReport(report)).toBe(false);
    expect(pilot.publish(work.id)).toBe(false);
    expect([pilot.acceptedCount, notion.publicationCount, orca.startCalls]).toEqual([1, 1, 1]);
    const after = notion.readPage("page");
    assert.ok(after);
    expect(after.resultBlock.text).toContain("안내서.md 4행");
    expect(after.resultBlock.text).toContain("help.txt 2행");
    expect(after.resultBlock.text).toContain("`demo show`를 `demo list`로");
    expect(after.resultBlock.text).toContain("지시 버전 1");
    expect(after).toEqual({
      ...edited,
      resultBlock: { id: edited.resultBlock.id, text: after.resultBlock.text },
    });
    expect(pilot.workForSubmission("row")?.state).toBe("published");
  });

  const mismatches: [string, (report: WorkerReport) => void][] = [
    [
      "project",
      (r) => {
        r.binding.projectId = "other";
      },
    ],
    [
      "work",
      (r) => {
        r.binding.workId = "other";
      },
    ],
    [
      "ADDE task",
      (r) => {
        r.binding.taskId = "other";
      },
    ],
    [
      "session",
      (r) => {
        r.binding.sessionId = "other";
      },
    ],
    [
      "instruction version",
      (r) => {
        r.binding.instructionVersion++;
      },
    ],
    [
      "assignment key",
      (r) => {
        r.binding.dispatchKey = "other";
      },
    ],
    [
      "receipt key",
      (r) => {
        r.receipt.dispatchKey = "other";
      },
    ],
    [
      "Orca run",
      (r) => {
        r.receipt.runId = "other";
      },
    ],
    [
      "Orca task",
      (r) => {
        r.receipt.taskId = "other";
      },
    ],
    [
      "Orca dispatch",
      (r) => {
        r.receipt.dispatchId = "other";
      },
    ],
    [
      "guide line",
      (r) => {
        r.evidence.guide.line++;
      },
    ],
    [
      "saved help text",
      (r) => {
        r.evidence.help.command = "demo show";
      },
    ],
  ];
  it.each(mismatches)(
    "refuses a mismatched %s while the real attempt is open",
    (_field, change) => {
      const { pilot, notion, report } = running();
      change(report);
      expect(pilot.receiveReport(report)).toBe(false);
      expect([pilot.acceptedCount, notion.publicationCount]).toEqual([0, 0]);
      expect(pilot.workForSubmission("row")?.state).toBe("running");
    },
  );

  it("requires both pieces of evidence and isolates two real local attempts from each other", () => {
    const { notion, pilot, orca, report } = running();
    notion.putPage(page("second-page"));
    notion.putSubmission(submission("second", "second-page"));
    pilot.poll();
    const second = pilot.workForSubmission("second");
    assert.ok(second?.attempt?.receipt);
    const otherReport = orca.report(second.attempt.binding.dispatchKey);
    assert.ok(otherReport);
    expect(pilot.receiveReport({ ...report, evidence: { guide: report.evidence.guide } })).toBe(
      false,
    );
    expect(pilot.receiveReport({ ...report, receipt: otherReport.receipt })).toBe(false);
    expect([pilot.acceptedCount, notion.publicationCount]).toEqual([0, 0]);
    expect(pilot.receiveReport(otherReport)).toBe(true);
    expect(notion.readPage("page")?.resultBlock.text).toBe("실행 전");
    expect(pilot.receiveReport(report)).toBe(true);
    expect([
      pilot.workCount,
      orca.startCalls,
      pilot.acceptedCount,
      notion.publicationCount,
    ]).toEqual([2, 2, 2, 2]);
  });

  it("keeps accepted evidence pending when the pinned block is replaced; retries only that target", () => {
    const { notion, pilot, work, report } = running();
    const changed = { ...page(), resultBlock: { id: "replacement", text: "사용자 문단" } };
    notion.putPage(changed);
    expect(pilot.receiveReport(report)).toBe(true);
    expect(pilot.receiveReport(report)).toBe(false);
    expect(pilot.workForSubmission("row")?.state).toBe("publication-pending");
    expect([pilot.acceptedCount, notion.publicationCount]).toEqual([1, 0]);
    expect(notion.readPage("page")).toEqual(changed);
    notion.putPage({ ...page(), projectId: "another-project" });
    expect(pilot.publish(work.id)).toBe(false);
    notion.putPage({ ...page(), dataSourceId: "another-source" });
    expect(pilot.publish(work.id)).toBe(false);
    notion.putPage(page());
    expect(pilot.publish(work.id)).toBe(true);
    expect(pilot.publish(work.id)).toBe(false);
    expect([pilot.acceptedCount, notion.publicationCount]).toEqual([1, 1]);
  });

  it("reads back the accepted text after a lost publication reply without issuing a second write", () => {
    const { notion, orca } = setup();
    const pilot = new NotionOrcaPilot(
      project,
      {
        submitted: (id) => notion.submitted(id),
        readPage: (id) => notion.readPage(id),
        writeResult(target, text) {
          notion.writeResult(target, text);
          throw new Error("reply lost after updating the result");
        },
      },
      orca,
    );
    notion.putSubmission(submission());
    pilot.poll();
    const work = pilot.workForSubmission("row");
    assert.ok(work?.attempt);
    const report = orca.report(work.attempt.binding.dispatchKey);
    assert.ok(report);
    expect(pilot.receiveReport(report)).toBe(true);
    expect(pilot.workForSubmission("row")?.state).toBe("publication-pending");
    expect(pilot.publish(work.id)).toBe(true);
    expect(pilot.workForSubmission("row")?.state).toBe("published");
    expect([pilot.acceptedCount, notion.publicationCount]).toEqual([1, 1]);
  });
});

describe("assignment gates and uncertain starts", () => {
  it("keeps a plan-gated Work with no attempt, start or result through repeat submissions and answers", () => {
    const config = { ...project, requiresPlanApproval: true };
    const { notion, orca, pilot } = setup(config);
    config.requiresPlanApproval = false;
    notion.putSubmission(submission());
    pilot.poll();
    notion.putSubmission(submission("second"));
    notion.putSubmission({ ...submission("answer"), kind: "answer" });
    pilot.poll();
    const work = pilot.workForSubmission("second");
    assert.ok(work);
    expect(work.id).toBe(pilot.workForSubmission("row")?.id);
    expect(work.state).toBe("awaiting-plan-approval");
    expect(work.attempt).toBeUndefined();
    expect(pilot.workForSubmission("answer")).toBeUndefined();
    expect(pilot.reconcile(work.id)).toBe(false);
    expect(pilot.receiveReport({ binding: { workId: work.id } })).toBe(false);
    expect([
      pilot.workCount,
      orca.startCalls,
      pilot.acceptedCount,
      notion.publicationCount,
    ]).toEqual([1, 0, 0, 0]);
  });

  it.each(["missing", "throw", "wrong key", "partial receipt"])(
    "uses only the original dispatch when the start reply is %s",
    (reply) => {
      const { notion, orca } = setup();
      const lookups: string[] = [];
      let visible = false;
      const port: OrcaPort = {
        start: (assignment) => {
          const receipt = orca.start(assignment);
          assert.ok(receipt);
          if (reply === "throw") throw new Error("start reply lost");
          if (reply === "wrong key") return { ...receipt, dispatchKey: "different" };
          if (reply === "partial receipt") return { ...receipt, dispatchId: "" };
          return undefined;
        },
        lookup: (key) => {
          lookups.push(key);
          return visible ? orca.lookup(key) : undefined;
        },
      };
      const pilot = new NotionOrcaPilot(project, notion, port);
      notion.putSubmission(submission());
      pilot.poll();
      const original = pilot.workForSubmission("row");
      assert.ok(original?.attempt);
      const key = original.attempt.binding.dispatchKey;
      expect(original.state).toBe("confirming-start");
      expect(original.attempt.receipt).toBeUndefined();
      const report = orca.report(key);
      assert.ok(report);
      expect(pilot.receiveReport(report)).toBe(false);
      notion.putSubmission(submission("second"));
      pilot.poll();
      expect(pilot.reconcile(original.id)).toBe(false);
      expect(pilot.reconcile(original.id)).toBe(false);
      expect(pilot.workForSubmission("second")?.attempt).toEqual(original.attempt);
      expect([
        pilot.workCount,
        orca.startCalls,
        pilot.acceptedCount,
        notion.publicationCount,
      ]).toEqual([1, 1, 0, 0]);
      visible = true;
      expect(pilot.reconcile(original.id)).toBe(true);
      expect(lookups).toEqual([key, key, key]);
      expect(pilot.workForSubmission("row")?.attempt?.receipt).toEqual(report.receipt);
      expect(pilot.receiveReport(report)).toBe(true);
      expect([orca.startCalls, pilot.acceptedCount, notion.publicationCount]).toEqual([1, 1, 1]);
    },
  );

  it("records the attempt before calling the worker and keeps the worker's instruction separate", () => {
    const { notion, orca } = setup();
    let recorded: string | undefined;
    const pilot = new NotionOrcaPilot(project, notion, {
      start(assignment) {
        recorded = pilot.workForSubmission("row")?.attempt?.binding.dispatchKey;
        pilot.poll();
        assignment.instruction.goal = "worker's copy";
        return orca.start(assignment);
      },
      lookup: (key) => orca.lookup(key),
    });
    notion.putSubmission(submission());
    pilot.poll();
    const work = pilot.workForSubmission("row");
    expect(recorded).toBeTruthy();
    expect(recorded).toBe(work?.attempt?.binding.dispatchKey);
    expect(work?.instruction).toEqual(instruction);
    expect([pilot.workCount, orca.startCalls]).toEqual([1, 1]);
  });

  it("keeps a finished attempt closed when the original start reply arrives after lookup and publication", () => {
    const { notion, orca } = setup();
    let report: WorkerReport | undefined;
    let acceptedDuringStart = false;
    const pilot = new NotionOrcaPilot(project, notion, {
      start(assignment) {
        const receipt = orca.start(assignment);
        pilot.reconcile(assignment.binding.workId);
        report = orca.report(assignment.binding.dispatchKey);
        acceptedDuringStart = pilot.receiveReport(report);
        return receipt;
      },
      lookup: (key) => orca.lookup(key),
    });
    notion.putSubmission(submission());
    pilot.poll();
    expect(acceptedDuringStart).toBe(true);
    expect(pilot.workForSubmission("row")?.state).toBe("published");
    expect(pilot.receiveReport(report)).toBe(false);
    expect([orca.startCalls, pilot.acceptedCount, notion.publicationCount]).toEqual([1, 1, 1]);
  });
});

describe("the two-file worker", () => {
  it("derives line numbers and matching commands from the supplied files", () => {
    const evidence = compareExample({
      id: "different-files",
      guide: "\r\n`tool check`\r\n",
      help: "tool check\t검사\r\n",
    });
    expect(evidence).toEqual({
      guide: { line: 2, command: "tool check" },
      help: { line: 1, command: "tool check" },
    });
    assert.ok(evidence);
    expect(renderComparison(evidence, 4)).toContain("일치합니다");
  });

  it("withholds the worker report if the two pieces of evidence cannot be identified", () => {
    expect(compareExample({ ...workspace, guide: "no command" })).toBeUndefined();
    expect(compareExample({ ...workspace, help: "" })).toBeUndefined();
    expect(compareExample({ ...workspace, guide: "`tool one`\n`tool two`" })).toBeUndefined();
    expect(compareExample({ ...workspace, help: "tool one\ntool two" })).toBeUndefined();
    const orca = new MemoryOrca(workspace);
    expect(orca.report("never-started")).toBeUndefined();
  });
});
