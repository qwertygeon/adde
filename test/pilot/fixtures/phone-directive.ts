import { expect, vi } from "vitest";
import { config, id, list, pageParent, run, text, target } from "./phone-answer.js";
import type { DirectiveTarget } from "../../../src/pilot/notion-orca/trial-directive.js";
export function directiveFixture(t: DirectiveTarget) {
  const p = t.publication,
    { binding } = p,
    user = binding.authorizedUserId,
    body = "영문 예시도 비교해 주세요";
  const created = "2026-12-02T12:04:00Z",
    resultTime = "2026-12-02T12:03:00Z";
  const schema = {
    object: "data_source",
    id: config.inboxId,
    properties: {
      이름: { id: "title", type: "title", title: {} },
      종류: { id: "kind", type: "select", select: { options: [{ name: "추가 지시" }] } },
      "처리 상태": { id: "status", type: "status", status: { options: [{ name: "제출됨" }] } },
      작업: { id: "work", type: "relation", relation: { data_source_id: config.workId } },
      "지시 사본": { id: "text%3F", type: "rich_text", rich_text: {} },
      "대상 결과 문단": { id: "block", type: "rich_text", rich_text: {} },
      "대상 결과 버전": { id: "result-v", type: "number", number: {} },
      "대상 지시 버전": { id: "instruction-v", type: "number", number: {} },
    },
  };
  const person = { object: "user", id: user };
  const row = {
    object: "page",
    id: id(75),
    parent: { type: "data_source_id", data_source_id: config.inboxId },
    in_trash: false,
    is_archived: false,
    created_time: created,
    last_edited_time: created,
    created_by: { ...person },
    last_edited_by: { ...person },
    properties: {
      kind: { id: "kind", type: "select", select: { name: "추가 지시" } },
      status: { id: "status", type: "status", status: { name: "제출됨" } },
      work: { id: "work", type: "relation", has_more: false, relation: [{ id: binding.pageId }] },
      text: text("text%3F", body),
      block: text("block", p.resultBlockId),
      v: { id: "result-v", type: "number", number: t.resultVersion },
      instruction: { id: "instruction-v", type: "number", number: p.attempt.instructionVersion },
    },
  };
  const base = {
    object: "block",
    parent: pageParent(binding.pageId),
    in_trash: false,
    has_children: false,
  };
  const result = {
    ...base,
    id: p.resultBlockId,
    type: "paragraph",
    paragraph: { rich_text: [run(t.text)] },
    last_edited_time: resultTime,
  };
  const heading = {
    ...base,
    id: id(83),
    type: "heading_2",
    heading_2: { rich_text: [run("결과")] },
  };
  const comment = {
    object: "comment",
    id: id(81),
    parent: pageParent(row.id),
    created_by: person,
    created_time: "2026-12-02T12:05:00Z",
    last_edited_time: "2026-12-02T12:05:00Z",
    rich_text: [run(body)],
  };
  const state = {
    rows: [row],
    direct: row,
    result,
    listed: result,
    heading,
    comment,
    includeComment: true,
    incomplete: false,
    workSource: config.workId,
  };
  const http = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(input instanceof Request ? input.url : input);
    expect(u.origin).toBe("https://api.notion.com");
    expect(init?.redirect).toBe("error");
    const path = u.pathname.slice(4),
      props = ["kind", "status", "work", "text?", "block", "result-v", "instruction-v"];
    if (path === "data_sources/" + p.inboxId) return Response.json(schema);
    if (path === "data_sources/" + p.inboxId + "/query") {
      expect(init?.method).toBe("POST");
      expect(u.searchParams.getAll("filter_properties")).toEqual(props);
      const query = JSON.parse(String(init?.body));
      expect(query.filter.and).toEqual([
        { property: "kind", select: { equals: "추가 지시" } },
        { property: "status", status: { equals: "제출됨" } },
        { property: "work", relation: { contains: binding.pageId } },
      ]);
      return Response.json(
        query.start_cursor
          ? { ...list([]), request_status: { type: state.incomplete ? "incomplete" : "complete" } }
          : list(state.rows, "next"),
      );
    }
    if (path === "users/" + user || path === "users/" + id(77) || path === "users/" + id(78)) {
      const uid = path.slice(6);
      return Response.json({ object: "user", id: uid, type: uid === id(77) ? "bot" : "person" });
    }
    if (path === "comments") {
      expect(u.searchParams.get("block_id")).toBe(row.id);
      return Response.json(list(state.includeComment ? [state.comment] : []));
    }
    if (path === "pages/" + row.id) {
      expect(u.searchParams.getAll("filter_properties")).toEqual(props);
      return Response.json(state.direct);
    }
    if (path === "pages/" + binding.pageId)
      return Response.json({
        object: "page",
        id: binding.pageId,
        parent: { type: "data_source_id", data_source_id: state.workSource },
      });
    if (path === "blocks/" + binding.pageId + "/children")
      return Response.json(list([state.heading, state.listed]));
    if (path === "blocks/" + p.resultBlockId) return Response.json(state.result);
    throw Error("Unexpected synthetic request");
  });
  return { state, row, result, comment, body, http };
}
export const sampleDirectiveTarget: DirectiveTarget = {
  publication: {
    inboxId: config.inboxId,
    workSourceId: config.workId,
    attempt: target.attempt,
    receipt: target.receipt,
    binding: target.binding,
    confirmationCommentId: target.confirmationCommentId,
    resultBlockId: target.resultBlockId,
    acceptedReport: {
      binding: target.attempt,
      receipt: target.receipt,
      evidence: {
        guide: { line: 4, command: "demo show" },
        help: { line: 2, command: "demo list" },
      },
    },
  },
  text: "최초 한국어 결과",
  resultVersion: 1,
};
