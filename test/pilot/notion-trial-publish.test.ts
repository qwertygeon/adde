import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderComparison } from "../../src/pilot/notion-orca/comparison.js";
import {
  readTrialDispatch,
  readTrialFollowUpReport,
  trialWorkerSpec,
} from "../../src/pilot/notion-orca/trial-dispatch.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { trialScopeQuestion, type TrialWorkerQuestion } from "../../src/pilot/notion-orca/orca.js";
import { readTrialAnswer, trialScopeAnswer } from "../../src/pilot/notion-orca/trial-answer.js";
import type {
  TrialAnswerObservation,
  TrialAnswerTransport,
} from "../../src/pilot/notion-orca/trial-answer-delivery.js";
import {
  publishNotionTrialResult,
  reconcileNotionTrialQuestion,
  recoverNotionTrialPublication,
  type NotionTrialPublication,
  type TrialQuestionTarget,
} from "../../src/pilot/notion-orca/trial-publish.js";
import { trialConfirmationText } from "../../src/pilot/notion-orca/trial-readiness.js";
import {
  runNotionTrial,
  type NotionTrialRunOptions,
} from "../../src/pilot/notion-orca/trial-run.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const config = { inboxId: id(1), workId: id(2), token: "fixture-only" };
const submissionId = id(3);
const pageId = id(4);
const authorizedUserId = id(5);
const resultBlockId = id(6);
const confirmationCommentId = id(7);
const questionBlockId = id(8);
const initialEdit = "2026-12-01T11:00:00.000Z";
const confirmedAt = "2026-12-01T11:02:00.000Z";
const instruction = {
  goal: "compare",
  constraints: "two files only",
  completion: "cite both lines",
};
const attempt = {
  projectId: "project-fixture",
  workId: "work-fixture",
  taskId: "task-fixture",
  sessionId: "session-fixture",
  attemptId: "attempt-fixture",
  instructionVersion: 1,
  dispatchKey: "dispatch-fixture",
};
const receipt = {
  dispatchKey: attempt.dispatchKey,
  runId: "run-1",
  taskId: "task-1",
  dispatchId: "dispatch-1",
};
const evidence = {
  guide: { line: 2, command: "tool init" },
  help: { line: 5, command: "tool start" },
};
const publication: NotionTrialPublication = {
  inboxId: config.inboxId,
  workSourceId: config.workId,
  binding: {
    submissionId,
    pageId,
    authorizedUserId,
    instruction,
    confirmationNotBefore: "2026-12-01T11:01:00Z",
  },
  resultBlockId,
  confirmationCommentId,
  attempt,
  receipt,
  acceptedReport: { binding: attempt, receipt, evidence },
};
const reportText = renderComparison(evidence, attempt.instructionVersion);

const annotations = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: "default",
};
const text = (content: string) => ({
  type: "text",
  text: { content, link: null },
  plain_text: content,
  href: null,
  annotations,
});
const parent = (page: string) => ({ type: "page_id", page_id: page });
const block = (blockId: string) => ({
  object: "block",
  id: blockId,
  parent: parent(pageId),
  has_children: false,
  in_trash: false,
  last_edited_time: initialEdit,
});
const heading = (n: number, value: string) => ({
  ...block(id(n)),
  type: "heading_2",
  heading_2: { rich_text: [text(value)] },
});
const paragraph = (blockId: string, ...runs: ReturnType<typeof text>[]) => ({
  ...block(blockId),
  type: "paragraph",
  paragraph: { rich_text: runs, color: "default" },
});
const page = (id: string, source: string) => ({
  object: "page",
  id,
  parent: { type: "data_source_id", data_source_id: source },
  is_archived: false,
  in_trash: false,
});
const person = { object: "user", id: authorizedUserId, type: "person" };
const comment = {
  object: "comment",
  id: confirmationCommentId,
  parent: parent(submissionId),
  created_by: { object: "user", id: authorizedUserId },
  created_time: confirmedAt,
  last_edited_time: confirmedAt,
  rich_text: [text(trialConfirmationText)],
};
const list = (results: unknown[]) => ({
  object: "list",
  results,
  has_more: false,
  next_cursor: null,
});
const source = (id: string, properties: Record<string, unknown>) => ({
  object: "data_source",
  id,
  properties,
});
const title = { id: "title", type: "title", title: {} };
const row = {
  ...page(submissionId, config.inboxId),
  created_by: person,
  properties: {
    work: { id: "relation", type: "relation", has_more: false, relation: [{ id: pageId }] },
    kind: { id: "kind", type: "select", select: { name: "실행 요청" } },
    status: { id: "status", type: "status", status: { name: "제출됨" } },
  },
};
const pageRoute = `GET /v1/pages/${pageId}`;
function phoneRow(submission: string, key: string, version = 1) {
  return {
    ...page(submission, config.inboxId),
    created_by: person,
    last_edited_by: person,
    created_time: confirmedAt,
    last_edited_time: confirmedAt,
    properties: {
      ...row.properties,
      kind: { id: "kind", type: "select", select: { name: "답변 제출" } },
      key: { id: "question-key", type: "rich_text", rich_text: [text(key)] },
      version: { id: "question-version", type: "number", number: version },
      copy: { id: "answer-copy", type: "rich_text", rich_text: [text(trialScopeAnswer)] },
    },
  };
}
const blockRoute = `GET /v1/blocks/${resultBlockId}`;
const patchRoute = `PATCH /v1/blocks/${resultBlockId}`;
const questionPatch = `PATCH /v1/blocks/${questionBlockId}`;
const held = (reason: string) => ({ status: "held", reason });
const published = (patch: string) => ({ status: "published", resultBlockId, patch });
const pending = (reason: string, patch = "uncertain") => ({
  status: "publication-pending",
  reason,
  patch,
});

function fakeNotion(checkCache = true) {
  const state = {
    requests: [row],
    execution: row,
    answers: [] as ReturnType<typeof phoneRow>[],
    answerComments: [] as (typeof comment)[],
    expectedReportText: reportText,
    workSource: config.workId,
    goal: instruction.goal,
    comment,
    listedBlockId: resultBlockId,
    result: paragraph(resultBlockId),
    question: paragraph(questionBlockId),
    questionSection: (): unknown[] => [heading(19, "열린 질문"), state.question],
    readQuestion: (): Response => Response.json(state.question),
    writeQuestion: (): Response => {
      state.question = paragraph(questionBlockId, text(trialScopeQuestion));
      return Response.json(state.question);
    },
    readBlock: (_count: number): Response => Response.json(state.result),
    write: (content: string): Response => {
      state.result = paragraph(resultBlockId, text(content));
      return Response.json(state.result);
    },
  };
  const calls: string[] = [];
  let blockReads = 0;
  const http: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "";
    const headers = new Headers(init?.headers);
    expect(url.origin).toBe("https://api.notion.com");
    expect(headers.get("Authorization")).toBe("Bearer fixture-only");
    expect(headers.get("Notion-Version")).toBe("2026-12-01");
    expect(init?.redirect).toBe("error");
    expect(init?.credentials).toBe("omit");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    if (method === "GET" && checkCache) expect(init?.cache).toBe("no-store");
    const route = `${method} ${url.pathname}`;
    calls.push(route);
    switch (route) {
      case `GET /v1/data_sources/${config.inboxId}`:
        return Response.json(
          source(config.inboxId, {
            name: title,
            작업: { id: "relation", type: "relation", relation: { data_source_id: config.workId } },
            종류: {
              id: "kind",
              type: "select",
              select: { options: [{ name: "실행 요청" }, { name: "답변 제출" }] },
            },
            "대상 질문 키": { id: "question-key", type: "rich_text", rich_text: {} },
            "대상 질문 버전": { id: "question-version", type: "number", number: {} },
            "답변 사본": { id: "answer-copy", type: "rich_text", rich_text: {} },
            "처리 상태": {
              id: "status",
              type: "status",
              status: { options: [{ name: "제출됨" }] },
            },
          }),
        );
      case `GET /v1/data_sources/${config.workId}`:
        return Response.json(source(config.workId, { name: title }));
      case `POST /v1/data_sources/${config.inboxId}/query`:
        return Response.json(
          list(
            JSON.parse(String(init?.body)).filter.and[0].select.equals === "실행 요청"
              ? state.requests
              : state.answers,
          ),
        );
      case pageRoute:
        return Response.json(page(pageId, state.workSource));
      case `GET /v1/pages/${submissionId}`:
        return Response.json(state.execution);
      case `GET /v1/blocks/${pageId}/children`:
        return Response.json(
          list([
            heading(10, "목표"),
            paragraph(id(11), text(state.goal)),
            heading(12, "범위와 제약"),
            paragraph(id(13), text(instruction.constraints)),
            heading(14, "완료 기준"),
            paragraph(id(15), text(instruction.completion)),
            ...state.questionSection(),
            heading(16, "결과"),
            { ...state.result, id: state.listedBlockId },
            heading(17, "사용 후기"),
            paragraph(id(18), text("사용자 원문")),
          ]),
        );
      case "GET /v1/comments":
        if (state.answers.some((answer) => answer.id === url.searchParams.get("block_id")))
          return Response.json(list(state.answerComments));
        expect(url.searchParams.get("block_id")).toBe(submissionId);
        return Response.json(list([state.comment]));
      case `GET /v1/users/${authorizedUserId}`:
        return Response.json(person);
      case blockRoute:
        return state.readBlock(++blockReads);
      case `GET /v1/blocks/${questionBlockId}`:
        return state.readQuestion();
      case questionPatch:
        expect(url.search).toBe("");
        expect(headers.get("Content-Type")).toBe("application/json");
        expect(JSON.parse(String(init?.body))).toEqual({
          paragraph: { rich_text: [{ type: "text", text: { content: trialScopeQuestion } }] },
        });
        return state.writeQuestion();
      case patchRoute:
        expect(url.search).toBe("");
        expect(headers.get("Content-Type")).toBe("application/json");
        expect(typeof init?.body).toBe("string");
        expect(JSON.parse(init?.body as string)).toEqual({
          paragraph: { rich_text: [{ type: "text", text: { content: state.expectedReportText } }] },
        });
        return state.write(state.expectedReportText);
      default:
        if (method === "GET") {
          const answer = state.answers.find((a) => url.pathname === "/v1/pages/" + a.id);
          if (answer) return Response.json(answer);
        }
        throw new Error(`Unexpected fixture route ${route}`);
    }
  };
  return { state, http, calls, patches: () => calls.filter((call) => call.startsWith("PATCH")) };
}

const questionTarget: TrialQuestionTarget = {
  inboxId: config.inboxId,
  workSourceId: config.workId,
  binding: publication.binding,
  resultBlockId,
  questionBlockId,
  confirmationCommentId,
  attempt,
  receipt,
  question: {
    key: attempt.dispatchKey + "/scope",
    version: 1,
    pageId,
    worker: {
      kind: "question",
      question: trialScopeQuestion,
      binding: attempt,
      receipt,
      hostId: "repo::/fixture",
      terminal: "term_fixture",
      incarnationId: "incarnation-1",
      threadId: "thread-1",
      turnId: "turn-1",
    },
  },
};

describe("publication of the original worker's first scope question", () => {
  it.each([false, true])(
    "recovers a lost scoped report PATCH against its original submission and answer policy, direct comment %s",
    async (strict) => {
      const f = fakeNotion();
      const old = {
        ...row,
        id: id(41),
        properties: {
          ...row.properties,
          work: { ...row.properties.work, relation: [{ id: id(42) }] },
        },
      };
      f.state.requests = [old, row];
      const scoped: NotionTrialPublication = {
        ...publication,
        acceptedReport: {
          binding: attempt,
          receipt,
          evidence,
          scopeCall: {
            worker: questionTarget.question.worker,
            callId: "call-original",
            sessionId: "session-original",
            input: {
              deliveryId: id(43),
              questionKey: questionTarget.question.key,
              version: 1,
              text: trialScopeAnswer,
            },
          },
        },
      };
      if (strict) {
        scoped.binding = { ...publication.binding, answerConfirmation: "direct-comment" };
        f.state.question = paragraph(questionBlockId, text(trialScopeQuestion));
        const prepared = phoneRow(id(54), questionTarget.question.key);
        f.state.answers = [prepared];
        const answerComment = {
          ...comment,
          id: id(55),
          parent: parent(prepared.id),
          rich_text: [text(trialScopeAnswer)],
          created_time: "2026-12-01T11:04:00Z",
          last_edited_time: "2026-12-01T11:04:00Z",
        };
        f.state.answerComments = [answerComment];
        const observed = await readTrialAnswer(
          config,
          { ...questionTarget, binding: scoped.binding },
          f.http,
        );
        if (observed.status !== "verified") throw Error("Missing fixture confirmation");
        scoped.confirmedAnswer = observed.answer;
        f.state.answerComments = [];
        expect(await publishNotionTrialResult(config, scoped, f.http)).toEqual(
          held("confirmation-required"),
        );
        expect(f.patches()).toEqual([]);
        f.state.answerComments = [answerComment];
      }
      f.state.expectedReportText = trialScopeAnswer + " 검토했습니다.\n" + reportText;
      f.state.write = (content) => {
        f.state.result = paragraph(resultBlockId, text(content));
        throw Error("lost response");
      };
      expect(await publishNotionTrialResult(config, scoped, f.http)).toEqual(
        published("uncertain"),
      );
      expect(await recoverNotionTrialPublication(config, scoped, f.http)).toEqual(
        published("uncertain"),
      );
      if (strict) {
        const original = f.state.answerComments[0]!;
        for (const changed of [
          { ...original, id: id(88) },
          { ...original, parent: parent(id(88)) },
          { ...original, created_by: { object: "user", id: id(88) } },
        ]) {
          f.state.answerComments = [changed];
          expect(await recoverNotionTrialPublication(config, scoped, f.http)).toEqual(
            pending("unavailable-result-block"),
          );
        }
        f.state.answerComments = [original];
        expect(await recoverNotionTrialPublication(config, scoped, f.http)).toEqual(
          published("uncertain"),
        );
      }
      f.state.execution = { ...row, properties: old.properties };
      expect(await recoverNotionTrialPublication(config, scoped, f.http)).toEqual(
        pending("unavailable-result-block"),
      );
      f.state.execution = row;
      expect(f.state.result.paragraph.rich_text).toEqual([text(f.state.expectedReportText)]);
      f.state.result = paragraph(resultBlockId, text("later user edit"));
      expect(await recoverNotionTrialPublication(config, scoped, f.http)).toEqual(
        pending("result-conflict"),
      );
      expect(f.patches()).toEqual([patchRoute]);
    },
  );
  it.each(["lost PATCH response", "occupied result", "matching result"] as const)(
    "follows the phone submission through the original worker and its existing result paragraph: %s",
    async (scenario) => {
      const dir = await mkdtemp(
        join(
          await realpath(new URL("../../node_modules", import.meta.url)),
          ".trial-phone-answer-",
        ),
      );
      const f = fakeNotion(false);
      const [guide, help] = await Promise.all([
        readFile(new URL("../../examples/notion-orca/안내서.md", import.meta.url), "utf8"),
        readFile(new URL("../../examples/notion-orca/help.txt", import.meta.url), "utf8"),
      ]);
      const comparison = {
        guide: { line: 4, command: "demo show" },
        help: { line: 2, command: "demo list" },
      };
      const scopedText = trialScopeAnswer + " 검토했습니다.\n" + renderComparison(comparison, 1);
      f.state.expectedReportText = scopedText;
      const workspaceId = join(dir, "two-files");
      const journal = join(dir, "sessions", "fixture.jsonl");
      const append = (...events: unknown[]) =>
        appendFile(journal, events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
          mode: 0o600,
        });
      const message = (role: "user" | "assistant", value: string) => ({
        type: "response_item",
        payload: {
          type: "message",
          role,
          ...(role === "assistant" && { phase: "final_answer" }),
          content: [{ type: role === "assistant" ? "output_text" : "input_text", text: value }],
        },
      });
      const event = (type: string, turn_id: string, last_agent_message?: string) => ({
        type: "event_msg",
        payload: { type, turn_id, last_agent_message },
      });
      const request = {
        ...publication.binding,
        instruction: {
          ...instruction,
          goal: "비교하기 전에 ‘영문 예시도 검토할까요?’라고 한 번 물어보세요.",
        },
      };
      f.state.goal = request.instruction.goal;
      let original: TrialWorkerQuestion;
      let nextTurn: TrialAnswerObservation["nextTurn"] = null;
      const start = vi.fn<NotionTrialRunOptions["start"]>(async (binding) => {
        const receipt = {
          dispatchKey: binding.dispatchKey,
          runId: "run_fixture",
          taskId: "task_fixture",
          dispatchId: "ctx_fixture",
        };
        original = { ...questionTarget.question.worker, binding, receipt };
        const { terminal, incarnationId, hostId, threadId, turnId } = original;
        await mkdir(join(dir, "sessions"), { mode: 0o700 });
        const db = openWorkflowDatabase(await import("node:sqlite"), join(dir, "state_5.sqlite"));
        try {
          db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT)");
          db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(threadId, journal, workspaceId);
        } finally {
          db.close();
        }
        await writeFile(
          join(dir, "orca-dispatch-intent.json"),
          JSON.stringify({
            key: binding.dispatchKey,
            run: receipt.runId,
            terminal,
            workspace: workspaceId,
            hostId,
          }),
          { mode: 0o600 },
        );
        await writeFile(
          join(dir, "prepared-terminal.json"),
          JSON.stringify({ key: binding.dispatchKey, hostId, handle: terminal, incarnationId }),
          { mode: 0o600 },
        );
        const question = JSON.stringify({
          kind: "question",
          key: binding.dispatchKey,
          question: original.question,
        });
        await append(
          { type: "session_meta", payload: { id: threadId, cwd: workspaceId } },
          event("task_started", turnId),
          message("user", trialWorkerSpec(binding, request.instruction)),
          message("assistant", question),
          event("task_complete", turnId, question),
        );
        return receipt;
      });
      const inspect = async (args: string[]) => {
        if (args.join(" ") === "orchestration worker-show --dispatch ctx_fixture")
          return {
            ...original.receipt,
            terminal: original.terminal,
            workspace: original.hostId,
            state: "ready",
          };
        if (args.join(" ") === "terminal show --terminal " + original.terminal)
          return {
            terminal: {
              handle: original.terminal,
              incarnationId: original.incarnationId,
              worktreeId: original.hostId,
              executionHostId: "local",
            },
          };
        throw Error("Unexpected worker operation");
      };
      const read = vi.fn<NotionTrialRunOptions["read"]>((attempt, receipt) =>
        readTrialDispatch(dir, workspaceId, dir, attempt, receipt, inspect),
      );
      const transport: TrialAnswerTransport = {
        async observe() {
          return original && { worker: original, nextTurn };
        },
        sendIfWaiting: vi.fn(async (expected, input) => {
          if (
            !original ||
            nextTurn ||
            expected.threadId !== original.threadId ||
            expected.turnId !== original.turnId
          )
            throw Error("Target no longer waiting");
          nextTurn = { parentTurnId: expected.turnId, turnId: "resumed-turn", role: "user", input };
          await append(
            event("task_started", nextTurn.turnId),
            message("user", JSON.stringify(input)),
          );
          throw Error("Simulated lost acknowledgement after acceptance");
        }),
      };
      const readFollowUp = vi.fn<NonNullable<NotionTrialRunOptions["readFollowUp"]>>(
        async (delivery) => {
          expect(delivery).toEqual({ worker: original, nextTurn });
          return readTrialFollowUpReport(dir, workspaceId, dir, delivery, inspect);
        },
      );
      const run = (withTransport = false) =>
        runNotionTrial({
          config,
          binding: request,
          storePath: join(dir, "trial.sqlite"),
          workspace: { id: workspaceId, guide, help },
          http: f.http,
          start,
          read,
          readFollowUp,
          ...(withTransport && { answerTransport: transport }),
        });
      try {
        f.state.comment = { ...comment, parent: parent(id(80)) };
        expect(await run()).toEqual(held("confirmation-required"));
        f.state.comment = {
          ...comment,
          id: id(81),
          rich_text: [text(trialConfirmationText + " ")],
        };
        expect(await run()).toEqual({ ...held("confirmation-text-mismatch"), mismatchCount: 1 });
        expect(start).not.toHaveBeenCalled();
        expect(f.patches()).toEqual([]);
        const stored = openWorkflowDatabase(
          await import("node:sqlite"),
          join(dir, "trial.sqlite"),
          { readOnly: true },
        );
        let dispatchKey;
        try {
          const pending = stored
            .prepare("SELECT attempt,readiness,receipt FROM notion_trial")
            .get();
          expect(pending).toMatchObject({ readiness: null, receipt: null });
          dispatchKey = JSON.parse(String(pending?.attempt)).dispatchKey;
        } finally {
          stored.close();
        }
        f.state.comment = comment;
        expect(await run()).toEqual({ status: "question-open" });
        expect(start.mock.calls[0]![0].dispatchKey).toBe(dispatchKey);
        const key = start.mock.calls[0]![0].dispatchKey + "/scope";
        f.state.answers.push(phoneRow(id(50), key, 0), phoneRow(id(51), "foreign-key"));
        expect(await run(true)).toEqual({ status: "question-open" });
        expect(transport.sendIfWaiting).not.toHaveBeenCalled();
        f.state.answers.push(phoneRow(id(52), key));
        expect(await run()).toEqual({ status: "answer-not-delivered" });
        f.state.answers.push(phoneRow(id(53), key));
        expect(readFollowUp).not.toHaveBeenCalled();
        expect(await run(true)).toEqual({ status: "report-pending" });
        expect(await run(true)).toEqual({ status: "report-pending" });
        expect(transport.sendIfWaiting).toHaveBeenCalledTimes(1);
        expect(transport.sendIfWaiting).toHaveBeenCalledWith(
          readFollowUp.mock.calls[0]![0].worker,
          expect.objectContaining({ text: trialScopeAnswer, questionKey: key, version: 1 }),
        );
        expect(f.patches()).toEqual([questionPatch]);
        const { worker, nextTurn: delivered } = readFollowUp.mock.calls[0]![0];
        const reported = JSON.stringify({
          kind: "answer-report",
          key: worker.binding.dispatchKey,
          deliveryId: delivered.input.deliveryId,
          scope: trialScopeAnswer,
          ...comparison,
        });
        await append(
          message("assistant", reported),
          event("task_complete", delivered.turnId, reported),
        );
        if (scenario === "occupied result") {
          // Even the ordinary, pre-answer comparison is someone else's existing text here.
          const existing = paragraph(resultBlockId, text(renderComparison(comparison, 1)));
          f.state.result = existing;
          expect(await run(true)).toEqual(held("result-conflict"));
          expect(await run()).toEqual({ status: "publication-pending", reason: "result-conflict" });
          expect(f.state.result).toEqual(existing);
          expect(f.patches()).toEqual([questionPatch]);
        } else {
          if (scenario === "matching result") {
            f.state.result = paragraph(resultBlockId, text(scopedText));
          } else {
            f.state.write = (content) => {
              f.state.result = paragraph(resultBlockId, text(content));
              f.state.readBlock = vi
                .fn()
                .mockImplementationOnce(() => {
                  throw Error("Lost readback");
                })
                .mockImplementation(() => Response.json(f.state.result));
              throw Error("Lost PATCH reply");
            };
            expect(await run(true)).toEqual({
              status: "publication-pending",
              reason: "lookup-incomplete",
            });
            f.state.listedBlockId = id(55);
            expect(await run()).toEqual({
              status: "publication-pending",
              reason: "unavailable-result-block",
            });
            f.state.listedBlockId = resultBlockId;
            const applied = f.state.result;
            f.state.result = paragraph(resultBlockId, text("사용자가 수정한 결과"));
            f.state.readBlock = () => Response.json(applied);
            expect(await run()).toEqual({
              status: "publication-pending",
              reason: "unavailable-result-block",
            });
            f.state.result = applied;
          }
          expect(await run()).toEqual({ status: "published" });
          expect(await run(true)).toEqual({ status: "published" });
          expect(f.state.result.paragraph.rich_text).toEqual([text(scopedText)]);
          expect(f.patches()).toEqual(
            scenario === "matching result" ? [questionPatch] : [questionPatch, patchRoute],
          );
        }
        expect(f.state.question.paragraph.rich_text).toEqual([text(trialScopeQuestion)]);
        expect(readFollowUp).toHaveBeenCalledTimes(3);
        expect(transport.sendIfWaiting).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledTimes(1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it("reopens SQLite after a lost PATCH reply, rereads the same paragraph and preserves the worker, result and feedback", async () => {
    const dir = await mkdtemp(
      join(
        await realpath(new URL("../../node_modules", import.meta.url)),
        ".trial-question-publish-",
      ),
    );
    const f = fakeNotion(false);
    const start = vi.fn<NotionTrialRunOptions["start"]>(async (binding) => ({
      ...receipt,
      dispatchKey: binding.dispatchKey,
    }));
    const read = vi.fn<NotionTrialRunOptions["read"]>(async (binding, receipt) => ({
      kind: "question",
      question: trialScopeQuestion,
      binding,
      receipt,
      hostId: "repo::/fixture",
      terminal: "term_fixture",
      incarnationId: "incarnation-1",
      threadId: "thread-1",
      turnId: "turn-1",
    }));
    const run = () =>
      runNotionTrial({
        config,
        binding: publication.binding,
        workspace: {
          id: "synthetic",
          guide: "# Guide\n`demo show`\n",
          help: "demo list  Saved help\n",
        },
        storePath: join(dir, "trial.sqlite"),
        http: f.http,
        start,
        read,
      });
    try {
      f.state.readQuestion = () => new Response(null, { status: 503 });
      expect(await run()).toEqual({ status: "incomplete" });
      expect(f.patches()).toEqual([]);
      f.state.readQuestion = () => Response.json(f.state.question);
      f.state.writeQuestion = () => {
        f.state.question = paragraph(questionBlockId, text(trialScopeQuestion));
        f.state.readQuestion = () => new Response(null, { status: 503 });
        throw Error("Reply lost after write");
      };
      expect(await run()).toEqual({ status: "question-publication-pending" });
      f.state.readQuestion = () => Response.json(f.state.question);
      expect(await run()).toEqual({ status: "question-open" });
      expect(await run()).toEqual({ status: "question-open" });
      f.state.questionSection = () => [heading(19, "사용자 메모"), f.state.question];
      expect(await run()).toEqual(held("unavailable-question-block"));
      f.state.questionSection = () => [heading(19, "열린 질문"), f.state.question];
      f.state.question = paragraph(questionBlockId, text("사용자가 편집한 문단"));
      expect(await run()).toEqual(held("question-conflict"));
      expect(f.state.result).toEqual(paragraph(resultBlockId));
      expect(f.patches()).toEqual([questionPatch]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([200, 503])(
    "keeps a %i send pending when the paragraph stays empty and never sends on recovery",
    async (status) => {
      const f = fakeNotion();
      f.state.writeQuestion = () => new Response(null, { status });
      expect(
        await reconcileNotionTrialQuestion(config, questionTarget, () => true, f.http),
      ).toEqual({
        status: "question-publication-pending",
      });
      expect(await reconcileNotionTrialQuestion(config, questionTarget, undefined, f.http)).toEqual(
        {
          status: "question-publication-pending",
        },
      );
      expect(f.patches()).toEqual([questionPatch]);
    },
  );

  it("rejects mismatched persisted question versions, keys, pages, sources and worker receipts before HTTP", async () => {
    const f = fakeNotion();
    for (const changes of [
      { question: { ...questionTarget.question, key: "another-question" } },
      { question: { ...questionTarget.question, version: 2 as 1 } },
      { question: { ...questionTarget.question, pageId: id(80) } },
      { workSourceId: id(81) },
      { attempt: { ...attempt, attemptId: "other-attempt" } },
      { receipt: { ...receipt, dispatchId: "other-dispatch" } },
    ]) {
      expect(
        await reconcileNotionTrialQuestion(
          config,
          { ...questionTarget, ...changes },
          () => true,
          f.http,
        ),
      ).toEqual(held("invalid-publication"));
    }
    expect(f.calls).toEqual([]);
  });

  it.each([
    [
      "foreign text",
      (f) => {
        f.state.question = paragraph(questionBlockId, text("original text"));
      },
      "question-conflict",
    ],
    [
      "matching text before our send",
      (f) => {
        f.state.question = paragraph(questionBlockId, text(trialScopeQuestion));
      },
      "question-conflict",
    ],
    [
      "richly formatted question",
      (f) => {
        f.state.question = paragraph(questionBlockId, {
          ...text(trialScopeQuestion),
          annotations: { ...annotations, bold: true },
        });
      },
      "question-conflict",
    ],
    [
      "ambiguous headings",
      (f) => {
        f.state.questionSection = () => [
          heading(19, "열린 질문"),
          f.state.question,
          heading(20, "열린 질문"),
        ];
      },
      "unavailable-question-block",
    ],
    [
      "two candidate paragraphs",
      (f) => {
        f.state.questionSection = () => [
          heading(19, "열린 질문"),
          f.state.question,
          paragraph(id(21)),
        ];
      },
      "unavailable-question-block",
    ],
    [
      "replacement paragraph",
      (f) => {
        f.state.questionSection = () => [heading(19, "열린 질문"), paragraph(id(21))];
      },
      "unavailable-question-block",
    ],
    [
      "paragraph moved after the list read",
      (f) => {
        f.state.readQuestion = () => Response.json({ ...f.state.question, parent: parent(id(21)) });
      },
      "unavailable-question-block",
    ],
    [
      "different block in the GET response",
      (f) => {
        f.state.readQuestion = () => Response.json(paragraph(resultBlockId));
      },
      "unavailable-question-block",
    ],
    [
      "inconsistent list and block contents",
      (f) => {
        f.state.questionSection = () => [
          heading(19, "열린 질문"),
          paragraph(questionBlockId, text("사용자 원문")),
        ];
      },
      "unavailable-question-block",
    ],
    [
      "changed submission instruction",
      (f) => {
        f.state.goal = "different";
      },
      "binding-mismatch",
    ],
    [
      "replaced submission confirmation",
      (f) => {
        f.state.comment = { ...comment, id: id(21) };
      },
      "confirmation-required",
    ],
  ] satisfies [string, (f: ReturnType<typeof fakeNotion>) => void, string][])(
    "holds %s without reserving a write",
    async (_name, change, reason) => {
      const f = fakeNotion();
      change(f);
      const reserve = vi.fn(() => true);
      expect(await reconcileNotionTrialQuestion(config, questionTarget, reserve, f.http)).toEqual(
        held(reason),
      );
      expect(reserve).not.toHaveBeenCalled();
      expect(f.patches()).toEqual([]);
    },
  );
});

describe("one-trial Notion publication", () => {
  it("keeps a text mismatch out of question and result writes and still requires the original approval for recovery", async () => {
    const f = fakeNotion();
    f.state.comment = { ...comment, id: id(30), rich_text: [text(trialConfirmationText + " ")] };
    const reserve = vi.fn(() => true);
    expect(await reconcileNotionTrialQuestion(config, questionTarget, reserve, f.http)).toEqual({
      ...held("confirmation-text-mismatch"),
      mismatchCount: 1,
    });
    expect(reserve).not.toHaveBeenCalled();
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual({
      ...held("confirmation-text-mismatch"),
      mismatchCount: 1,
    });
    f.state.result = paragraph(resultBlockId, text(reportText));
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      pending("unavailable-result-block"),
    );
    f.state.comment = { ...comment, id: id(31) };
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      pending("unavailable-result-block"),
    );
    f.state.comment = comment;
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      published("uncertain"),
    );
    expect(f.patches()).toEqual([]);
  });

  it("verifies the original submission and pins before patching just the existing result paragraph and reading it back", async () => {
    const f = fakeNotion();
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      published("acknowledged"),
    );
    const checkBoundTarget = [
      `GET /v1/data_sources/${config.inboxId}`,
      `GET /v1/data_sources/${config.workId}`,
      `POST /v1/data_sources/${config.inboxId}/query`,
      `GET /v1/pages/${submissionId}`,
      pageRoute,
      `GET /v1/blocks/${pageId}/children`,
      "GET /v1/comments",
      `GET /v1/users/${authorizedUserId}`,
      blockRoute,
    ];
    expect(f.calls).toEqual([
      pageRoute,
      blockRoute,
      ...checkBoundTarget,
      patchRoute,
      pageRoute,
      blockRoute,
      ...checkBoundTarget,
    ]);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      published("not-sent"),
    );
    expect(f.patches()).toEqual([patchRoute]);
  });

  it.each([
    ["the configured data source differs from the pinned one", { workSourceId: id(50) }],
    ["the result ID contains an arbitrary URL", { resultBlockId: "https://example.com" }],
    [
      "the accepted report belongs to a different attempt",
      { attempt: { ...attempt, attemptId: "attempt-other" } },
    ],
    ["the instruction version differs", { attempt: { ...attempt, instructionVersion: 2 } }],
    [
      "the accepted report has a different receipt",
      { receipt: { ...receipt, dispatchId: "dispatch-other" } },
    ],
  ])("blocks all HTTP when %s", async (_reason, override) => {
    const f = fakeNotion();
    expect(await publishNotionTrialResult(config, { ...publication, ...override }, f.http)).toEqual(
      held("invalid-publication"),
    );
    expect(f.calls).toEqual([]);
  });

  it.each([
    ["changed instruction", { goal: "new goal" }, "binding-mismatch"],
    [
      "replaced confirmation comment",
      { comment: { ...comment, id: id(50) } },
      "confirmation-required",
    ],
    ["replaced result block", { listedBlockId: id(50) }, "unavailable-result-block"],
    ["moved work page", { workSource: id(50) }, "unavailable-result-block"],
    [
      "wrong result parent",
      { result: { ...paragraph(resultBlockId), parent: parent(id(50)) } },
      "unavailable-result-block",
    ],
    ["wrong result ID", { result: paragraph(id(50)) }, "unavailable-result-block"],
    [
      "trashed result",
      { result: { ...paragraph(resultBlockId), in_trash: true } },
      "unavailable-result-block",
    ],
  ])("does not write with %s", async (_name, override, reason) => {
    const f = fakeNotion();
    Object.assign(f.state, override);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(held(reason));
    expect(f.patches()).toEqual([]);
  });

  it.each([
    ["user text", text("사용자가 직접 쓴 결과")],
    ["whitespace", text(" ")],
    ["empty text in an existing run", text("")],
    [
      "modified formatting with identical plain text",
      { ...text(reportText), annotations: { ...annotations, bold: true } },
    ],
  ])("preserves %s", async (_reason, run) => {
    const f = fakeNotion();
    f.state.result = paragraph(resultBlockId, run);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      held("result-conflict"),
    );
    expect(f.calls).toEqual([pageRoute, blockRoute]);
  });

  it("preserves a user edit observed on the last block read after readiness", async () => {
    const f = fakeNotion();
    f.state.readBlock = (count) =>
      Response.json(
        count === 1 ? f.state.result : paragraph(resultBlockId, text("fresh user edit")),
      );
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      held("result-conflict"),
    );
    expect(f.calls.slice(-2)).toEqual([`GET /v1/users/${authorizedUserId}`, blockRoute]);
    expect(f.patches()).toEqual([]);
  });

  it("reconciles a 503 received after Notion applies the write", async () => {
    const f = fakeNotion();
    f.state.write = (content) => {
      f.state.result = paragraph(resultBlockId, text(content));
      return new Response(null, { status: 503 });
    };
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      published("uncertain"),
    );
    expect(f.calls.slice(f.calls.indexOf(patchRoute) + 1)).toContain(
      `GET /v1/pages/${submissionId}`,
    );
    expect(f.calls.at(-1)).toBe(blockRoute);
    expect(f.patches()).toEqual([patchRoute]);
  });

  it("leaves a lost write reply pending until read-only recovery observes the accepted report", async () => {
    const f = fakeNotion();
    f.state.write = () => {
      throw new TypeError("connection lost");
    };
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      pending("empty-result"),
    );
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      pending("empty-result"),
    );
    expect(f.calls.slice(-2)).toEqual([pageRoute, blockRoute]);

    f.state.result = paragraph(resultBlockId, text("user wrote here after the send"));
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      pending("result-conflict"),
    );
    f.state.result = paragraph(
      resultBlockId,
      text(reportText.slice(0, 10)),
      text(reportText.slice(10)),
    );
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      published("uncertain"),
    );
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      published("uncertain"),
    );
    expect(f.patches()).toEqual([patchRoute]);
  });

  it("requires the independent block read even if the PATCH returns the expected content", async () => {
    const f = fakeNotion();
    f.state.readBlock = (count) =>
      count === 3 ? new Response(null, { status: 502 }) : Response.json(f.state.result);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      pending("lookup-incomplete", "acknowledged"),
    );
    expect(await recoverNotionTrialPublication(config, publication, f.http)).toEqual(
      published("uncertain"),
    );
    expect(f.patches()).toEqual([patchRoute]);
  });

  it("defers readback on a provider rate limit", async () => {
    const f = fakeNotion();
    f.state.write = () => new Response(null, { status: 429, headers: { "Retry-After": "15" } });
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual({
      ...pending("rate-limited"),
      retryAfterSeconds: 15,
    });
    expect(f.calls.at(-1)).toBe(patchRoute);
    expect(f.patches()).toEqual([patchRoute]);
  });

  it("does not follow a redirect from the PATCH endpoint", async () => {
    const f = fakeNotion();
    f.state.write = () => Response.redirect("https://example.com", 307);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      pending("empty-result"),
    );
    expect(f.calls.slice(-3)).toEqual([patchRoute, pageRoute, blockRoute]);
  });

  it("serializes simultaneous publication of the same result block inside one process", async () => {
    const f = fakeNotion();
    const first = publishNotionTrialResult(config, publication, f.http);
    expect(await publishNotionTrialResult(config, publication, f.http)).toEqual(
      held("publication-in-progress"),
    );
    expect(await first).toEqual(published("acknowledged"));
    expect(f.patches()).toEqual([patchRoute]);
  });
});
