import { describe, expect, it } from "vitest";
import { readinessReporter } from "../../scripts/notion-trial-watch.js";
import {
  readNotionTrialReadiness,
  trialConfirmationText,
  type NotionTrialBinding,
} from "../../src/pilot/notion-orca/trial-readiness.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const config = { inboxId: id(1), workId: id(2), token: "fixture-only" };
const binding: NotionTrialBinding = {
  submissionId: id(3),
  pageId: id(4),
  authorizedUserId: id(5),
  instruction: { goal: "compare", constraints: "two files only", completion: "cite both lines" },
  confirmationNotBefore: "2026-12-01T11:01:00Z",
};
const { submissionId, pageId, authorizedUserId, instruction } = binding;
const resultBlockId = id(10);
const commentId = id(11);
const initialEdit = "2026-12-01T11:00:00.000Z";
const confirmedAt = "2026-12-01T11:02:00.000Z";

const dataSource = (source: string, properties: Record<string, unknown>) => ({
  object: "data_source",
  id: source,
  properties,
});
const title = { id: "title", type: "title", title: {} };
const inbox = dataSource(config.inboxId, {
  name: title,
  작업: { id: "relation", type: "relation", relation: { data_source_id: config.workId } },
  종류: { id: "kind", type: "select", select: { options: [{ name: "실행 요청" }] } },
  "처리 상태": { id: "status", type: "status", status: { options: [{ name: "제출됨" }] } },
});
const work = dataSource(config.workId, { name: title });
const page = (page: string, source: string) => ({
  object: "page",
  id: page,
  parent: { type: "data_source_id", data_source_id: source },
  is_archived: false,
  in_trash: false,
});
const row = {
  ...page(submissionId, config.inboxId),
  created_by: { object: "user", type: "person", id: authorizedUserId },
  properties: {
    work: { id: "relation", type: "relation", has_more: false, relation: [{ id: pageId }] },
    kind: { id: "kind", type: "select", select: { name: "실행 요청" } },
    status: { id: "status", type: "status", status: { name: "제출됨" } },
  },
};

const text = (content: string) => ({
  type: "text",
  text: { content, link: null },
  plain_text: content,
  href: null,
});
const parent = (page: string) => ({ type: "page_id", page_id: page });
const heading = (value: string) => ({
  object: "block",
  type: "heading_2",
  parent: parent(pageId),
  last_edited_time: initialEdit,
  has_children: false,
  heading_2: { rich_text: [text(value)] },
});
const paragraph = (value?: string) => ({
  object: "block",
  id: value === undefined ? resultBlockId : undefined,
  type: "paragraph",
  parent: parent(pageId),
  last_edited_time: initialEdit,
  has_children: false,
  paragraph: { rich_text: value === undefined ? [] : [text(value)] },
});
const instructions = [
  heading("목표"),
  paragraph(instruction.goal),
  heading("범위와 제약"),
  paragraph(instruction.constraints),
  heading("완료 기준"),
  paragraph(instruction.completion),
];
const reportBlocks = [heading("결과"), paragraph()];
const feedbackBlocks = [heading("사용 후기"), paragraph("untouched")];
const body = [...instructions, ...reportBlocks, ...feedbackBlocks];
const person = { object: "user", id: authorizedUserId, type: "person" };
const comment = {
  object: "comment",
  id: commentId,
  parent: parent(submissionId),
  created_by: { object: "user", id: authorizedUserId },
  created_time: confirmedAt,
  last_edited_time: confirmedAt,
  rich_text: [text(trialConfirmationText)],
};
const list = (results: unknown[], next: string | null = null) => ({
  object: "list",
  results,
  has_more: next !== null,
  next_cursor: next,
});

function fakeNotion({
  bodies = [list(body)],
  comments = [list([comment])],
  rows = [list([row])],
  submission = row,
  user = person,
}: {
  bodies?: unknown[];
  comments?: unknown[];
  rows?: unknown[];
  submission?: typeof row;
  user?: typeof person | Response;
} = {}) {
  const calls: [method: string, path: string, cursor: string | null][] = [];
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
    calls.push([
      method,
      url.pathname,
      url.searchParams.get("start_cursor") ??
        (typeof init?.body === "string" ? JSON.parse(init.body).start_cursor : null) ??
        null,
    ]);
    switch (`${method} ${url.pathname}`) {
      case `GET /v1/data_sources/${config.inboxId}`:
        return Response.json(inbox);
      case `GET /v1/data_sources/${config.workId}`:
        return Response.json(work);
      case `POST /v1/data_sources/${config.inboxId}/query`:
        return Response.json(rows.shift());
      case `GET /v1/pages/${pageId}`:
        return Response.json(page(pageId, config.workId));
      case `GET /v1/pages/${submissionId}`:
        expect(url.searchParams.getAll("filter_properties").sort()).toEqual([
          "kind",
          "relation",
          "status",
        ]);
        return Response.json(submission);
      case `GET /v1/blocks/${pageId}/children`:
        return Response.json(bodies.shift());
      case `GET /v1/users/${authorizedUserId}`:
        return user instanceof Response ? user : Response.json(user);
      case "GET /v1/comments": {
        expect(url.searchParams.get("block_id")).toBe(submissionId);
        const reply = comments.shift();
        return reply instanceof Response ? reply : Response.json(reply);
      }
      default:
        throw new Error("Unexpected fixture route");
    }
  };
  return { http, calls };
}

const incomplete = { status: "incomplete" };
const unbound = { status: "held", reason: "binding-mismatch" };
const blockedResult = { status: "held", reason: "unavailable-result-block" };
const awaiting = { status: "held", reason: "confirmation-required" };
const mismatch = { status: "held", reason: "confirmation-text-mismatch", mismatchCount: 1 };
const differentText = {
  ...comment,
  id: id(23),
  rich_text: [text(trialConfirmationText.replace("제출의", "제출에"))],
};

describe("one-submission trial readiness", () => {
  it("requires a fresh confirmation on the separate submission when the same person already approved the first one", async () => {
    const original = structuredClone(row);
    original.id = id(71);
    original.properties.work.relation = [{ id: id(72) }];
    const oldApproval = { ...comment, id: id(73), parent: parent(original.id) };
    const check = (comments: unknown[]) =>
      readNotionTrialReadiness(
        config,
        binding,
        fakeNotion({
          rows: [list([original, row])],
          comments: [list(comments)],
        }).http,
      );
    expect(await check([oldApproval])).toEqual(awaiting);
    expect(await check([oldApproval, comment])).toMatchObject({
      status: "ready",
      confirmationCommentId: commentId,
    });
  });
  it("reads the pinned result and verifies one direct fresh confirmation across cursor pages", async () => {
    const f = fakeNotion({
      bodies: [list([...instructions, reportBlocks[0]], "more-blocks"), list(body.slice(7))],
      rows: [list([], "more-rows"), list([row])],
      comments: [
        list(
          [{ ...comment, id: id(12), rich_text: [text("other conversation")] }],
          "more-comments",
        ),
        list([{ ...comment, parent: { type: "block_id", block_id: submissionId } }]),
      ],
    });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual({
      status: "ready",
      resultBlockId,
      confirmationCommentId: commentId,
    });
    expect(f.calls).toEqual([
      ["GET", `/v1/data_sources/${config.inboxId}`, null],
      ["GET", `/v1/data_sources/${config.workId}`, null],
      ["POST", `/v1/data_sources/${config.inboxId}/query`, null],
      ["POST", `/v1/data_sources/${config.inboxId}/query`, "more-rows"],
      ["GET", `/v1/pages/${submissionId}`, null],
      ["GET", `/v1/pages/${pageId}`, null],
      ["GET", `/v1/blocks/${pageId}/children`, null],
      ["GET", `/v1/blocks/${pageId}/children`, "more-blocks"],
      ["GET", "/v1/comments", null],
      ["GET", "/v1/comments", "more-comments"],
      ["GET", `/v1/users/${authorizedUserId}`, null],
    ]);
  });

  it.each([
    ["another submission", { submissionId: id(20) }],
    ["another work page", { pageId: id(21) }],
    ["changed goal", { instruction: { ...instruction, goal: "earlier goal" } }],
    ["changed constraints", { instruction: { ...instruction, constraints: "earlier scope" } }],
    [
      "changed completion criteria",
      { instruction: { ...instruction, completion: "earlier outcome" } },
    ],
  ])("holds for %s", async (_name, override) => {
    const f = fakeNotion();
    expect(await readNotionTrialReadiness(config, { ...binding, ...override }, f.http)).toEqual(
      unbound,
    );
    expect(f.calls.some((call) => call[1] === "/v1/comments")).toBe(false);
    if ("submissionId" in override || "pageId" in override)
      expect(f.calls.some((call) => call[1].startsWith("/v1/pages/"))).toBe(false);
  });

  it("selects just the bound submission and work page across a prior and a current submitted request", async () => {
    const secondRow = {
      ...row,
      id: id(20),
      properties: {
        ...row.properties,
        work: { ...row.properties.work, relation: [{ id: id(21) }] },
      },
    };
    const f = fakeNotion({ rows: [list([secondRow], "next"), list([row])] });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual({
      status: "ready",
      resultBlockId,
      confirmationCommentId: commentId,
    });
    expect(f.calls.filter((call) => call[1].startsWith("/v1/pages/"))).toEqual([
      ["GET", `/v1/pages/${submissionId}`, null],
      ["GET", `/v1/pages/${pageId}`, null],
    ]);
  });
  it.each([
    "duplicate",
    "conflicting duplicate",
    "foreign source",
    "wrong ID",
    "relinked",
    "partial",
    "multiple",
  ] as const)("rejects %s when selecting the execution submission", async (reason) => {
    const submission = structuredClone(row);
    if (reason === "foreign source") submission.parent.data_source_id = id(99);
    if (reason === "wrong ID") submission.id = id(98);
    if (reason === "relinked") submission.properties.work.relation = [{ id: id(88) }];
    if (reason === "partial") submission.properties.work.has_more = true;
    if (reason === "multiple") submission.properties.work.relation.push({ id: id(88) });
    const duplicate = {
      ...row,
      parent: {
        ...row.parent,
        data_source_id: reason === "conflicting duplicate" ? id(77) : config.inboxId,
      },
    };
    const repeated = reason.endsWith("duplicate");
    const f = fakeNotion({
      rows: repeated ? [list([row], "more"), list([duplicate])] : [list([row])],
      submission,
    });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(
      repeated ? incomplete : unbound,
    );
    expect(
      f.calls.some(([, path]) => path === "/v1/comments" || path === "/v1/pages/" + pageId),
    ).toBe(false);
  });

  it.each([
    ["missing result heading", []],
    ["missing paragraph", [heading("결과")]],
    ["previous report", [heading("결과"), paragraph("existing content")]],
    ["two result headings", [...reportBlocks, ...reportBlocks]],
    ["two paragraphs", [...reportBlocks, paragraph()]],
    ["nested paragraph", [heading("결과"), { ...paragraph(), has_children: true }]],
    ["nested heading", [...reportBlocks, { ...heading("하위 제목"), type: "heading_3" }]],
    ["toggle heading", [{ ...heading("결과"), has_children: true }, paragraph()]],
    ["unbound paragraph", [heading("결과"), { ...paragraph(), parent: undefined }]],
  ])("holds for result structure with %s", async (_name, blocks) => {
    const f = fakeNotion({ bodies: [list([...instructions, ...blocks, ...feedbackBlocks])] });
    const expected = _name === "unbound paragraph" ? incomplete : blockedResult;
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(expected);
    expect(f.calls.some((call) => call[1] === "/v1/comments")).toBe(false);
  });

  it("holds when the target block ID also appears in another section", async () => {
    const f = fakeNotion({
      bodies: [list([...body.slice(0, -1), { ...paragraph("feedback"), id: resultBlockId }])],
    });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(blockedResult);
  });

  it.each([
    ["no comment even though the submitter is the allowed person", []],
    ["wrong author", [{ ...comment, created_by: { object: "user", id: id(22) } }]],
    ["bot-marked author", [{ ...comment, created_by: { ...comment.created_by, type: "bot" } }]],
    ["work page comment", [{ ...comment, parent: parent(pageId) }]],
    ["nested block comment", [{ ...comment, parent: { type: "block_id", block_id: id(22) } }]],
    [
      "hyperlinked text",
      [
        {
          ...comment,
          rich_text: [{ ...text(trialConfirmationText), href: "https://example.com" }],
        },
      ],
    ],
    ["edited comment", [{ ...comment, last_edited_time: "2026-12-01T11:03:00.000Z" }]],
    ["trashed comment", [{ ...comment, in_trash: true }]],
    [
      "comment before the pinned snapshot",
      [{ ...comment, created_time: initialEdit, last_edited_time: initialEdit }],
    ],
    ["more than one matching confirmation", [comment, { ...comment, id: id(12) }]],
  ])("holds for %s", async (_name, values) => {
    const f = fakeNotion({ comments: [list(values)] });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(awaiting);
    expect(f.calls.some((call) => call[1].startsWith("/v1/users/"))).toBe(false);
  });

  it.each([differentText, { ...comment, rich_text: [text(trialConfirmationText + " ")] }])(
    "reports a fresh direct human comment whose plain text differs",
    async (candidate) => {
      const f = fakeNotion({ comments: [list([candidate])] });
      expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(mismatch);
      expect(f.calls.at(-1)?.[1]).toBe("/v1/users/" + authorizedUserId);
    },
  );

  it.each([
    ["another author", { created_by: { object: "user", id: id(24) } }],
    ["a bot-marked author", { created_by: { object: "user", id: authorizedUserId, type: "bot" } }],
    ["the work page", { parent: parent(pageId) }],
    ["an answer row", { parent: parent(id(25)) }],
    ["a nested paragraph", { parent: { type: "block_id", block_id: id(26) } }],
    ["an old comment", { created_time: initialEdit, last_edited_time: initialEdit }],
    ["an edited comment", { last_edited_time: "2026-12-01T11:04:00Z" }],
    ["a comment without a valid date", { created_time: "invalid" }],
    ["a trashed comment", { in_trash: true }],
    ["a linked comment", { rich_text: [{ ...text("other"), href: "https://example.invalid/" }] }],
    ["a partial comment", { has_more: true }],
    ["an empty comment", { rich_text: [] }],
  ] satisfies [string, Record<string, unknown>][])(
    "keeps ordinary confirmation waiting for nonmatching text on %s",
    async (_case, changes) => {
      const f = fakeNotion({ comments: [list([{ ...differentText, ...changes }])] });
      expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(awaiting);
      expect(f.calls.some(([, path]) => path.startsWith("/v1/users/"))).toBe(false);
    },
  );

  it("reports a mismatch only after verifying the person and finishing the whole comment list", async () => {
    const bot = fakeNotion({ comments: [list([differentText])], user: { ...person, type: "bot" } });
    expect(await readNotionTrialReadiness(config, binding, bot.http)).toEqual(awaiting);
    for (const last of [new Response(null, { status: 403 }), list([differentText])]) {
      const f = fakeNotion({ comments: [list([differentText], "next"), last] });
      expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(incomplete);
    }
  });

  it("counts distinct eligible comments across pages even when their text and timestamps are identical", async () => {
    const second = { ...differentText, id: id(42) };
    const output: string[] = [];
    const report = readinessReporter((line) => output.push(line));
    for (let check = 0; check < 10; check++) {
      const first = fakeNotion({ comments: [list([differentText])] });
      report(await readNotionTrialReadiness(config, binding, first.http));
    }
    const skipped = [
      { ...differentText, id: id(43), created_by: { object: "user", id: id(53) } },
      { ...differentText, id: id(44), parent: parent(id(54)) },
      { ...differentText, id: id(45), created_time: initialEdit, last_edited_time: initialEdit },
      { ...differentText, id: id(46), in_trash: true },
      { ...differentText, id: id(47), has_more: true },
      { ...differentText, id: id(48), last_edited_time: "invalid" },
      {
        ...differentText,
        id: id(49),
        rich_text: [{ ...text("fixture"), href: "https://example.invalid/" }],
      },
    ];
    for (const pages of [
      [list([differentText, ...skipped], "next"), list([second])],
      [list([second, ...skipped], "next"), list([differentText])],
    ]) {
      const f = fakeNotion({ comments: pages });
      const observed = await readNotionTrialReadiness(config, binding, f.http);
      report(observed);
      expect(observed).toEqual({
        ...mismatch,
        mismatchCount: 2,
      });
    }
    const ready = fakeNotion({
      comments: [list([differentText, second], "next"), list([comment])],
    });
    const approved = await readNotionTrialReadiness(config, binding, ready.http);
    report(approved);
    expect(approved).toEqual({
      status: "ready",
      resultBlockId,
      confirmationCommentId: commentId,
    });
    expect(output.map((line) => JSON.parse(line))).toEqual([
      mismatch,
      { ...mismatch, mismatchCount: 2, observedAt: expect.any(String) },
      { status: "ready", observedAt: expect.any(String) },
    ]);
  });

  it("accepts one later exact confirmation across pages and preserves duplicate protection", async () => {
    const f = fakeNotion({
      comments: [
        list([{ ...differentText, id: id(28), created_time: "invalid" }, differentText], "next"),
        list([comment]),
      ],
    });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toMatchObject({
      status: "ready",
      confirmationCommentId: comment.id,
    });
    const doubled = fakeNotion({
      comments: [list([differentText, comment, { ...comment, id: id(27) }])],
    });
    expect(await readNotionTrialReadiness(config, binding, doubled.http)).toEqual(awaiting);
  });

  it("does not reuse a confirmation after an instruction was edited and restored", async () => {
    const reedited = { ...heading("목표"), last_edited_time: "2026-12-01T11:05:00.000Z" };
    const f = fakeNotion({ bodies: [list([reedited, ...body.slice(1)])] });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(awaiting);
  });

  it("holds when the confirmation author's retrieved user is a bot", async () => {
    const f = fakeNotion({ user: { ...person, type: "bot" } });
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(awaiting);
  });

  it.each([
    ["denied comments", () => fakeNotion({ comments: [new Response(null, { status: 403 })] })],
    [
      "later comment page failed",
      () =>
        fakeNotion({ comments: [list([comment], "more"), new Response(null, { status: 502 })] }),
    ],
    [
      "duplicate across pages",
      () => fakeNotion({ comments: [list([comment], "more"), list([comment])] }),
    ],
    ["repeated cursor", () => fakeNotion({ comments: [list([], "more"), list([], "more")] })],
    ["wrong retrieved person", () => fakeNotion({ user: { ...person, id: id(14) } })],
    [
      "nonexistent retrieved person",
      () => fakeNotion({ user: new Response(null, { status: 404 }) }),
    ],
  ])("returns incomplete for %s", async (_name, createFixture) => {
    const f = createFixture();
    expect(await readNotionTrialReadiness(config, binding, f.http)).toEqual(incomplete);
  });

  it("fails closed on a malformed caller timestamp before any request", async () => {
    const f = fakeNotion();
    expect(
      await readNotionTrialReadiness(
        config,
        { ...binding, confirmationNotBefore: "today" },
        f.http,
      ),
    ).toEqual(incomplete);
    expect(f.calls).toEqual([]);
  });
});
