import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPilotDispatchKey, newPilotId } from "../../src/pilot/notion-orca/ids.js";
import {
  MemoryNotion,
  type PilotPage,
  type Submission,
} from "../../src/pilot/notion-orca/notion.js";
import { MemoryOrca } from "../../src/pilot/notion-orca/orca.js";
import { NotionOrcaPilot } from "../../src/pilot/notion-orca/pilot.js";
import {
  canonicalJsonDigest,
  createWork,
  deriveSignalDedupKey,
  executeCommand,
  parseEntityId,
  parseProjectId,
  type WorkSource,
} from "../../src/workflow/domain/index.js";
import {
  at,
  decidePlan,
  draft,
  entityId,
  foldCommits,
  meta,
  mustCommit,
  mustOk,
  planInput,
  testDeps,
} from "../workflow/domain/helpers/fixtures.js";

it("keeps pilot identifiers compatible with existing v2 receipts", () => {
  for (const kind of ["work", "task", "attempt", "dispatch"] as const) {
    expect(parseEntityId(kind, newPilotId(kind)).ok).toBe(true);
  }
  expect(parseProjectId(newPilotId("project")).ok).toBe(true);
  expect(newPilotId("session")).toMatch(/^session-[a-f0-9]{32}$/);
  const keys = [
    "dsp_A",
    "dsp_" + "9".repeat(64),
    "dsp_",
    "dsp_" + "9".repeat(65),
    "tsk_A",
    "dsp_a-b",
  ];
  for (const key of keys) {
    expect(isPilotDispatchKey(key)).toBe(parseEntityId("dispatch", key).ok);
  }
});

const workspace = {
  id: "example-files",
  guide: readFileSync("examples/notion-orca/안내서.md", "utf8"),
  help: readFileSync("examples/notion-orca/help.txt", "utf8"),
};
const projectId = mustOk(parseProjectId("prj_Example"));
const timestamp = "2030-04-02T09:00:00Z";
const page: PilotPage = {
  id: "guide-page",
  dataSourceId: "task-source",
  projectId,
  title: "안내서의 명령 확인",
  instruction: {
    version: 1,
    goal: "두 파일 비교",
    constraints: "읽기 전용",
    completion: "줄과 수정안",
  },
  feedback: "내 메모",
  resultBlock: { id: "guide-result", text: "" },
};
const firstRow: Submission = {
  id: "submission-one",
  dataSourceId: "inbox",
  kind: "run",
  status: "submitted",
  pageIds: [page.id],
  author: { kind: "person", id: "example-person" },
  submittedAt: timestamp,
};

function intake(requiresPlanApproval = false, notion = new MemoryNotion()) {
  const orca = new MemoryOrca(workspace);
  const config = {
    id: projectId,
    inboxId: firstRow.dataSourceId,
    workSourceId: page.dataSourceId,
    allowedUsers: [firstRow.author.id],
    workspace,
    requiresPlanApproval,
  };
  const pilot = new NotionOrcaPilot(config, notion, orca, () => timestamp);
  notion.putPage(page);
  notion.putSubmission(firstRow);
  pilot.poll();
  return { notion, orca, pilot };
}

function running({ pilot, orca }: ReturnType<typeof intake>) {
  const work = pilot.workForSubmission(firstRow.id);
  assert.ok(work?.attempt?.receipt);
  const report = orca.report(work.attempt.binding.dispatchKey);
  assert.ok(report);
  return { work, report };
}

function counts({ notion, orca, pilot }: ReturnType<typeof intake>) {
  return {
    works: pilot.workCount,
    starts: orca.startCalls,
    accepted: pilot.acceptedCount,
    writes: notion.publicationCount,
    publishedLocations: Number(Boolean(notion.readPage(page.id)?.resultBlock.text)),
  };
}
const published = { works: 1, starts: 1, accepted: 1, writes: 1, publishedLocations: 1 };

describe("one comparison Work over the in-memory Notion and Orca ports", () => {
  it("returns the comparison from the actual example files to the original block", () => {
    const env = intake();
    const { work, report } = running(env);
    expect(env.pilot.receiveReport(report)).toBe(true);
    expect(counts(env)).toEqual(published);
    const result = env.notion.readPage(page.id);
    expect(result?.resultBlock.id).toBe(work.target.blockId);
    expect(result?.resultBlock.text).toContain("안내서.md 4행: `demo show`");
    expect(result?.resultBlock.text).toContain("help.txt 2행: `demo list`");
    expect(result?.feedback).toBe(page.feedback);
  });

  it("reuses the first Work, attempt, receipt, target and instruction after both kinds of duplicate", () => {
    const env = intake();
    const { work, report } = running(env);
    env.notion.putPage({
      ...page,
      instruction: { ...page.instruction, version: 2, goal: "수정한 지시" },
    });
    env.pilot.poll();
    const second = { ...firstRow, id: "submission-two" };
    env.notion.putSubmission(second);
    env.pilot.poll();
    const alias = env.pilot.workForSubmission(second.id);
    expect(alias).toMatchObject({
      id: work.id,
      instruction: work.instruction,
      attempt: work.attempt,
      target: work.target,
    });
    expect(alias?.submissions.map((r) => r.rowId)).toEqual([firstRow.id, second.id]);
    expect(env.pilot.receiveReport(report)).toBe(true);
    expect(counts(env)).toEqual(published);
    expect(env.notion.readPage(page.id)?.resultBlock.text).toContain("지시 버전 1");
    expect(env.notion.readPage(page.id)?.instruction.version).toBe(2);
    const after = env.notion.readPage(page.id);
    assert.ok(after);
    env.notion.putPage({ ...after, feedback: "두 파일을 다시 비교해 주세요." });
    env.pilot.poll();
    expect(counts(env)).toEqual(published);
    expect(env.notion.readPage(page.id)?.resultBlock).toEqual(after.resultBlock);
  });

  it("waits for note approval across duplicates and a scope answer", () => {
    const env = intake(true);
    env.notion.putSubmission({ ...firstRow, id: "resubmit" });
    env.notion.putSubmission({ ...firstRow, id: "reply", kind: "answer" });
    env.pilot.poll();
    const work = env.pilot.workForSubmission("resubmit");
    expect(work?.id).toBe(env.pilot.workForSubmission(firstRow.id)?.id);
    expect(work?.state).toBe("awaiting-plan-approval");
    expect(work?.attempt).toBeUndefined();
    expect(env.pilot.workForSubmission("reply")).toBeUndefined();
    expect(counts(env)).toEqual({
      works: 1,
      starts: 0,
      accepted: 0,
      writes: 0,
      publishedLocations: 0,
    });
  });

  it("ignores a foreign attempt and confirms the accepted report by reading after a lost write reply", () => {
    class LostReply extends MemoryNotion {
      override writeResult(...args: Parameters<MemoryNotion["writeResult"]>): boolean {
        super.writeResult(...args);
        throw new Error("reply lost after the update");
      }
    }
    const env = intake(false, new LostReply());
    const { work, report } = running(env);
    const dupe = structuredClone(report);
    expect(
      env.pilot.receiveReport({
        ...report,
        binding: { ...report.binding, attemptId: "att_other" },
      }),
    ).toBe(false);
    expect(counts(env)).toEqual({
      works: 1,
      starts: 1,
      accepted: 0,
      writes: 0,
      publishedLocations: 0,
    });
    expect(env.pilot.receiveReport(report)).toBe(true);
    expect(env.pilot.workForSubmission(firstRow.id)?.state).toBe("publication-pending");
    expect(env.pilot.receiveReport(dupe)).toBe(false);
    expect(env.pilot.publish(work.id)).toBe(true);
    expect(env.pilot.workForSubmission(firstRow.id)?.state).toBe("published");
    expect(counts(env)).toEqual(published);
  });
});

it("reconstructs the current v2 note approval from domain events and keeps remote input outside that approval", () => {
  const deps = testDeps("comparison");
  const command = {
    kind: "create_work",
    meta: meta(at(timestamp)),
    projectId,
    title: page.title,
    objective: page.instruction.goal,
    source: { kind: "markdown", documentId: "management-note" },
  } as const;
  // Feed the current command boundary the proposed, as yet unregistered, source from the wire.
  expect(
    createWork(deps, {
      ...command,
      source: { kind: "notion_submission", receiptId: firstRow.id } as unknown as WorkSource,
    }),
  ).toMatchObject({ kind: "rejected", rejection: { reason: "invalid_input" } });
  const created = mustCommit(createWork(deps, command));
  const planning = mustCommit(
    executeCommand(deps, created.aggregate, {
      kind: "start_planning",
      expectedRevision: created.aggregate.work.revision,
      meta: command.meta,
    }),
  );
  const proposed = mustCommit(
    executeCommand(deps, planning.aggregate, {
      kind: "propose_plan",
      expectedRevision: planning.aggregate.work.revision,
      meta: command.meta,
      summary: "두 파일 비교",
      plan: planInput([draft("compare")]),
    }),
  );
  const replayed = foldCommits([created.commit, planning.commit, proposed.commit]);
  expect(replayed).toEqual(proposed.aggregate);
  expect(replayed.work.state).toBe("WAITING_APPROVAL");
  expect(Object.keys(replayed.tasks)).toHaveLength(0);
  expect(decidePlan(deps, replayed, "grant", { actorSource: "unknown" })).toMatchObject({
    kind: "rejected",
    reason: "provenance_not_human",
  });
  const accepted = decidePlan(deps, replayed, "grant", { actorSource: "human_local" });
  assert.ok(accepted.kind === "accepted");
  expect(Object.keys(accepted.aggregate.tasks)).toHaveLength(1);
  expect(accepted.aggregate.work.planRevision).toBe(1);
});

it("derives the v2 result observation key from the ADDE dispatch and the complete normalized envelope", () => {
  const { report } = running(intake());
  const dispatchId = entityId("dispatch", "dsp_RegisteredComparison");
  expect(dispatchId).not.toBe(report.receipt.dispatchId);
  expect(dispatchId).not.toBe(report.binding.dispatchKey);
  const envelope = {
    dispatchId,
    taskId: entityId("task", report.binding.taskId),
    sid: report.binding.sessionId,
    attemptId: entityId("attempt", report.binding.attemptId),
    attemptNo: 1,
    producedAt: timestamp,
    result: {
      status: "completed",
      summary: "두 파일 비교",
      data: report.evidence,
      evidence: { artifacts: ["안내서.md", "help.txt"] },
    },
  };
  const key = (candidate: typeof envelope) =>
    mustOk(
      deriveSignalDedupKey({
        signalType: "agent_result",
        dispatchId: candidate.dispatchId,
        resultContentHash: mustOk(canonicalJsonDigest(candidate)),
      }),
    );
  expect(key(structuredClone(envelope))).toBe(key(envelope));
  expect(key({ ...envelope, attemptId: entityId("attempt", "att_other") })).not.toBe(key(envelope));
  expect(key({ ...envelope, result: { ...envelope.result, summary: "다른 보고" } })).not.toBe(
    key(envelope),
  );
});
