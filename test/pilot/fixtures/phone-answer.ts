import { expect, vi } from "vitest";
import { readTrialAnswer, trialScopeAnswer } from "../../../src/pilot/notion-orca/trial-answer.js";
import { trialScopeQuestion } from "../../../src/pilot/notion-orca/orca.js";
import type { TrialQuestionTarget } from "../../../src/pilot/notion-orca/trial-publish.js";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const config = { inboxId: id(1), workId: id(2), token: "fixture-only" };
export const binding = {
  submissionId: id(3),
  pageId: id(4),
  authorizedUserId: id(5),
  confirmationNotBefore: "2026-12-01T12:00:00Z",
  instruction: { goal: "compare", constraints: "two files", completion: "both lines" },
};
const attempt = {
  projectId: "project-fixture",
  workId: "work-fixture",
  taskId: "task-fixture",
  sessionId: "session-fixture",
  attemptId: "attempt-fixture",
  dispatchKey: "dispatch-fixture",
  instructionVersion: 1,
};
const receipt = {
  dispatchKey: attempt.dispatchKey,
  runId: "run-fixture",
  taskId: "task-fixture",
  dispatchId: "dispatch-fixture",
};
const worker = {
  kind: "question",
  question: trialScopeQuestion,
  binding: attempt,
  receipt,
  hostId: "host-fixture",
  terminal: "term_fixture",
  incarnationId: "instance",
  threadId: "thread",
  turnId: "question-turn",
} as const;
export const target: TrialQuestionTarget = {
  inboxId: config.inboxId,
  workSourceId: config.workId,
  binding,
  attempt,
  receipt,
  questionBlockId: id(6),
  resultBlockId: id(7),
  confirmationCommentId: id(8),
  question: { key: attempt.dispatchKey + "/scope", version: 1, pageId: binding.pageId, worker },
};
const opened = "2026-12-01T12:01:00Z";
export const submitted = "2026-12-01T12:02:00Z",
  confirmed = "2026-12-01T12:03:00Z";
const annotations = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: "default",
};
export const run = (s: string) => ({
  type: "text",
  text: { content: s, link: null as null | { url: string } },
  plain_text: s,
  href: null,
  annotations,
});
export const text = (id: string, value: string) => ({
  id,
  type: "rich_text",
  rich_text: [run(value)],
});
export function row(n = 9) {
  return {
    object: "page",
    id: id(n),
    parent: { type: "data_source_id", data_source_id: config.inboxId },
    in_trash: false,
    is_archived: false,
    created_time: submitted,
    last_edited_time: submitted,
    created_by: { object: "user", id: binding.authorizedUserId },
    last_edited_by: { object: "user", id: binding.authorizedUserId },
    properties: {
      kind: { id: "kind", type: "select", select: { name: "답변 제출" } },
      status: { id: "status", type: "status", status: { name: "제출됨" } },
      work: { id: "work", type: "relation", has_more: false, relation: [{ id: binding.pageId }] },
      key: text("key%3F", target.question.key),
      version: { id: "version", type: "number", number: 1 },
      copy: text("copy", trialScopeAnswer),
    },
  };
}
const schema = {
  object: "data_source",
  id: config.inboxId,
  properties: {
    이름: { id: "title", type: "title", title: {} },
    종류: { id: "kind", type: "select", select: { options: [{ name: "답변 제출" }] } },
    "처리 상태": { id: "status", type: "status", status: { options: [{ name: "제출됨" }] } },
    작업: { id: "work", type: "relation", relation: { data_source_id: config.workId } },
    "대상 질문 키": { id: "key%3F", type: "rich_text", rich_text: {} },
    "대상 질문 버전": { id: "version", type: "number", number: {} },
    "답변 사본": { id: "copy", type: "rich_text", rich_text: {} },
  },
};
export const pageParent = (id: string) => ({ type: "page_id", page_id: id });
const block = {
  object: "block",
  id: target.questionBlockId,
  type: "paragraph",
  parent: pageParent(binding.pageId),
  in_trash: false,
  has_children: false,
  last_edited_time: opened,
  paragraph: { rich_text: [run(trialScopeQuestion)] },
};
export function confirmation() {
  return {
    object: "comment",
    id: id(11),
    parent: pageParent(id(9)),
    created_by: { object: "user", id: binding.authorizedUserId },
    created_time: confirmed,
    last_edited_time: confirmed,
    rich_text: [run(trialScopeAnswer)],
  };
}
export const list = (results: unknown[], cursor: string | null = null) => ({
  object: "list",
  results,
  has_more: cursor !== null,
  next_cursor: cursor,
});
export function fixture() {
  const answer = row();
  const state = {
    schema: structuredClone(schema),
    workSource: config.workId,
    block: structuredClone(block),
    items: [answer],
    comments: [confirmation()],
    direct: (id: string) => state.items.find((item) => item.id === id),
    finalPage: () => list([]),
    userKind: (user: string) => (user === id(10) ? "bot" : "person"),
  };
  const calls: string[] = [];
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe("https://api.notion.com");
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    const route = init?.method + " " + url.pathname;
    calls.push(route);
    const projection = ["kind", "status", "work", "key?", "version", "copy"];
    if (route === "GET /v1/data_sources/" + config.inboxId) return Response.json(state.schema);
    if (route === "POST /v1/data_sources/" + config.inboxId + "/query") {
      expect(url.searchParams.getAll("filter_properties")).toEqual(projection);
      const body = JSON.parse(String(init?.body));
      expect(body.filter.and).toEqual([
        { property: "kind", select: { equals: "답변 제출" } },
        { property: "status", status: { equals: "제출됨" } },
        { property: "work", relation: { contains: binding.pageId } },
      ]);
      return Response.json(
        body.start_cursor === undefined ? list(state.items, "second") : state.finalPage(),
      );
    }
    if (route.startsWith("GET /v1/users/")) {
      const user = url.pathname.split("/").at(-1)!;
      return Response.json({ object: "user", id: user, type: state.userKind(user) });
    }
    if (route === "GET /v1/comments") {
      expect(url.searchParams.get("block_id")).toBe(answer.id);
      return Response.json(list(state.comments));
    }
    if (route === "GET /v1/pages/" + binding.pageId)
      return Response.json({
        object: "page",
        id: binding.pageId,
        parent: { type: "data_source_id", data_source_id: state.workSource },
      });
    if (route.startsWith("GET /v1/pages/")) {
      expect(url.searchParams.getAll("filter_properties")).toEqual(projection);
      return Response.json(state.direct(url.pathname.split("/").at(-1)!));
    }
    if (route === "GET /v1/blocks/" + target.questionBlockId) return Response.json(state.block);
    throw Error("Unexpected fixture route");
  });
  return { answer, state, calls, http, read: () => readTrialAnswer(config, target, http) };
}
