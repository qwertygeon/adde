import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { notionReadCommand } from "../../scripts/notion-read.js";
import { readNotionOnce } from "../../src/pilot/notion-orca/read.js";

type Json = Record<string, unknown>;
const syntheticId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const inboxId = syntheticId(1);
const workId = syntheticId(2);
const rowId = syntheticId(3);
const pageId = syntheticId(4);
const actorId = syntheticId(5);
const otherId = syntheticId(6);
const config = { inboxId, workId, token: "fixture-only" };
const kindKey = "k%3Ax";
const statusKey = "s%3Fx";
const relationKey = "r%26x";
const title = { id: "title", type: "title", title: {} };
const rel = { type: "relation", id: relationKey, relation: { data_source_id: workId } };
const kind = { id: kindKey, type: "select", select: { options: [{ name: "실행 요청" }] } };
const status = (type: string) => ({
  id: statusKey,
  type,
  [type]: { options: [{ name: "제출됨" }] },
});
const schema = (id: string, properties: Json) => ({ object: "data_source", id, properties });
const inbox = (fields: Json = {}) =>
  schema(inboxId, { 이름: title, 종류: kind, "처리 상태": status("status"), 작업: rel, ...fields });
const work = schema(workId, { "작업 제목": { ...title, id: "w%25t" } });
const parent = (id: string) => ({ type: "data_source_id", data_source_id: id });
const page = {
  object: "page",
  id: pageId,
  parent: parent(workId),
  in_trash: false,
  is_archived: false,
};
const relation = { id: relationKey, type: "relation", relation: [{ id: pageId }], has_more: false };
function properties(
  workLink: Json = relation,
  kindName = "실행 요청",
  statusName = "제출됨",
  statusType = "status",
) {
  // Responses use display-name keys; match the stable IDs discovered in the schema.
  return {
    "kind label": { id: kindKey, type: "select", select: { name: kindName } },
    "status label": { id: statusKey, type: statusType, [statusType]: { name: statusName } },
    "relation label": workLink,
  };
}
const row = (overrides: Json = {}) => ({
  ...page,
  id: rowId,
  parent: parent(inboxId),
  created_by: { object: "user", id: actorId, type: "bot" },
  last_edited_by: { object: "user", id: otherId, type: "person" },
  properties: properties(),
  ...overrides,
});
function list(results: unknown[], cursor: string | null = null) {
  return { object: "list", results, has_more: cursor !== null, next_cursor: cursor };
}
const block = (type: string, ...runs: string[]) => ({
  object: "block",
  type,
  parent: { type: "page_id", page_id: pageId },
  has_children: false,
  [type]: {
    rich_text: runs.map((plain_text) => ({
      type: "text",
      plain_text,
      text: { content: plain_text },
    })),
  },
});
const heading = (...runs: string[]) => block("heading_2", ...runs);
const para = (...runs: string[]) => block("paragraph", ...runs);
const body = [
  heading("목", "표"),
  para("alpha ", "beta"),
  heading("범위와 제약"),
  para("limit"),
  heading("완료 기준"),
  para("finish"),
];
const instruction = { goal: "alpha beta", constraints: "limit", completion: "finish" };
const noCounts = {
  submitted: 0,
  instructionsRead: 0,
  held: 0,
  authorsObserved: 0,
  awaitingConfirmation: 0,
};

/** No sockets. Keep only request shape and a boolean credential check in the trace. */
function fixtureHttp(...replies: unknown[]) {
  const calls: { url: URL; method: string | undefined; body: unknown; pinned: boolean }[] = [];
  const http: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      pinned:
        url.origin === "https://api.notion.com" &&
        init?.redirect === "error" &&
        init.credentials === "omit" &&
        headers.get("Authorization") === "Bearer fixture-only" &&
        headers.get("Notion-Version") === "2026-12-01" &&
        !!init.signal,
    });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("Unexpected fixture request");
    if (reply instanceof Error) throw reply;
    if (typeof reply === "function") return reply(init?.signal);
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { http, calls, routes: () => calls.map((c) => `${c.method} ${c.url.pathname}`) };
}
const metaRoutes = [`GET /v1/data_sources/${inboxId}`, `GET /v1/data_sources/${workId}`];
const queryRoute = `POST /v1/data_sources/${inboxId}/query`;
const pageRoute = `GET /v1/pages/${pageId}`;
const childrenRoute = `GET /v1/blocks/${pageId}/children`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("one-shot Notion read", () => {
  it("returns zero counts for an exhausted empty inbox", async () => {
    const fixture = fixtureHttp(inbox(), work, list([]));
    expect(await readNotionOnce(config, fixture.http)).toEqual({
      status: "complete",
      counts: noCounts,
      instructions: [],
    });
    expect(fixture.routes()).toEqual([...metaRoutes, queryRoute]);
  });
  it("follows both cursor streams, confirms the page and reconstructs only the three H2 sections", async () => {
    const inboxCursor = "synthetic-inbox/+?=";
    const blockCursor = "synthetic-block/+?=";
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([], inboxCursor),
      { ...list([row()]), request_status: { type: "complete" } },
      page,
      list([para("before"), ...body.slice(0, 2)], blockCursor),
      list([
        para("second line"),
        ...body.slice(2),
        heading("열린 질문"),
        para("private question"),
        heading("결과"),
        para("private result"),
        heading("사용 후기"),
        para("private feedback"),
      ]),
    );
    const result = await readNotionOnce(
      { ...config, inboxId: inboxId.replaceAll("-", "") },
      fixture.http,
    );
    expect(result).toEqual({
      status: "complete",
      counts: {
        submitted: 1,
        instructionsRead: 1,
        held: 0,
        authorsObserved: 1,
        awaitingConfirmation: 1,
      },
      instructions: [
        {
          submissionId: rowId,
          pageId,
          instruction: { ...instruction, goal: "alpha beta\nsecond line" },
        },
      ],
    });
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      queryRoute,
      pageRoute,
      childrenRoute,
      childrenRoute,
    ]);
    expect(fixture.calls.every((c) => c.pinned)).toBe(true);
    const filter = {
      and: [
        { property: kindKey, select: { equals: "실행 요청" } },
        { property: statusKey, status: { equals: "제출됨" } },
      ],
    };
    const query = { result_type: "page", archive_status: "active", filter };
    expect(fixture.calls[2]?.body).toEqual(query);
    expect(fixture.calls[3]?.body).toEqual({ ...query, start_cursor: inboxCursor });
    for (const c of fixture.calls.slice(2, 4)) {
      expect(c.url.search).toBe(
        "?filter_properties=k%3Ax&filter_properties=s%3Fx&filter_properties=r%26x",
      );
    }
    expect(fixture.calls[4]?.url.search).toBe("?filter_properties=w%25t");
    expect(fixture.calls[5]?.url.search).toBe("");
    expect(fixture.calls[6]?.url.searchParams.get("start_cursor")).toBe(blockCursor);
  });

  it("rechecks source, kind and status even if the filtered query returns unrelated pages", async () => {
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([
        row({ properties: properties(relation, "실행 요청", "초안") }),
        row({ properties: properties(relation, "답변 제출") }),
        row({ parent: parent(otherId) }),
        row({ parent: { type: "database_id", database_id: inboxId } }),
      ]),
    );
    expect(await readNotionOnce(config, fixture.http)).toEqual({
      status: "complete",
      counts: noCounts,
      instructions: [],
    });
    expect(fixture.routes()).toEqual([...metaRoutes, queryRoute]);
  });

  it("keeps two submissions to one page distinct and never substitutes the last editor", async () => {
    const partialUser = { object: "user", id: actorId }; // The API may omit the user type.
    const fixture = fixtureHttp(
      inbox({ "처리 상태": status("select") }),
      work,
      list([
        row({
          created_by: partialUser,
          properties: properties(relation, "실행 요청", "제출됨", "select"),
        }),
        row({
          id: otherId,
          created_by: null,
          properties: properties(relation, "실행 요청", "제출됨", "select"),
        }),
      ]),
      page,
      list(body),
      page,
      list(body),
    );
    const result = await readNotionOnce(config, fixture.http);
    expect(result).toEqual({
      status: "complete",
      counts: {
        submitted: 2,
        instructionsRead: 2,
        held: 0,
        authorsObserved: 1,
        awaitingConfirmation: 2,
      },
      instructions: [rowId, otherId].map((submissionId) => ({ submissionId, pageId, instruction })),
    });
    expect(fixture.calls[2]?.body).toMatchObject({
      filter: { and: [expect.anything(), { property: statusKey, select: { equals: "제출됨" } }] },
    });
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      pageRoute,
      childrenRoute,
      pageRoute,
      childrenRoute,
    ]);
  });

  it.each([
    ["empty", { ...relation, relation: [] }],
    ["multiple", { ...relation, relation: [{ id: pageId }, { id: otherId }] }],
    ["partial", { ...relation, has_more: true }],
    ["unknown completeness", { ...relation, has_more: undefined }],
    ["invalid page ID", { ...relation, relation: [{ id: "../private" }] }],
  ] as const)("holds a %s relation before retrieving any page", async (_why, link) => {
    const fixture = fixtureHttp(inbox(), work, list([row({ properties: properties(link) })]));
    expect(await readNotionOnce(config, fixture.http)).toEqual({
      status: "complete",
      instructions: [],
      counts: {
        submitted: 1,
        instructionsRead: 0,
        held: 1,
        authorsObserved: 1,
        awaitingConfirmation: 1,
      },
    });
    expect(fixture.routes()).toEqual([...metaRoutes, queryRoute]);
  });

  it.each([
    ["archived submission", { is_archived: true }, {}, false],
    ["trashed submission", { in_trash: true }, {}, false],
    ["archived work page", {}, { is_archived: true }, true],
    ["trashed work page", {}, { in_trash: true }, true],
    ["wrong page ID", {}, { id: otherId }, true],
    ["foreign work source", {}, { parent: parent(otherId) }, true],
    ["wrong parent kind", {}, { parent: { type: "page_id", page_id: workId } }, true],
  ] as const)(
    "holds a matching row with %s, with zero child reads",
    async (_why, submission, target, getPage) => {
      const fixture = fixtureHttp(inbox(), work, list([row(submission)]), { ...page, ...target });
      expect(await readNotionOnce(config, fixture.http)).toEqual({
        status: "complete",
        instructions: [],
        counts: {
          submitted: 1,
          instructionsRead: 0,
          held: 1,
          authorsObserved: 1,
          awaitingConfirmation: 1,
        },
      });
      expect(fixture.routes()).toEqual([
        ...metaRoutes,
        queryRoute,
        ...(getPage ? [pageRoute] : []),
      ]);
    },
  );

  it.each([
    ["missing section", body.slice(0, 4)],
    ["empty section", [...body.slice(0, 5), para("  ")]],
    ["duplicate section", [...body, heading("목표"), para("second goal")]],
    [
      "unsupported heading level",
      [...body.slice(0, 4), block("heading_3", "완료 기준"), para("unrelated")],
    ],
    ["nested content", [...body, { ...para("outer"), has_children: true }]],
    ["non-paragraph instruction", [...body, block("bulleted_list_item", "extra condition")]],
  ] as const)(
    "holds an incomplete body (%s) and continues to the next submission",
    async (_why, badBlocks) => {
      const fixture = fixtureHttp(
        inbox(),
        work,
        list([row(), row({ id: otherId })]),
        page,
        list([...badBlocks]),
        page,
        list(body),
      );
      expect(await readNotionOnce(config, fixture.http)).toEqual({
        status: "complete",
        counts: {
          submitted: 2,
          instructionsRead: 1,
          held: 1,
          authorsObserved: 2,
          awaitingConfirmation: 2,
        },
        instructions: [{ submissionId: otherId, pageId, instruction }],
      });
      expect(fixture.routes()).toEqual([
        ...metaRoutes,
        queryRoute,
        pageRoute,
        childrenRoute,
        pageRoute,
        childrenRoute,
      ]);
    },
  );
});

describe("incomplete reads", () => {
  it.each([
    ["identical sources", { workId: inboxId }],
    ["invalid source", { inboxId: "//example.invalid" }],
    ["empty credential", { token: "" }],
  ] as const)("makes no request for %s", async (_why, change) => {
    const fixture = fixtureHttp();
    expect(await readNotionOnce({ ...config, ...change }, fixture.http)).toEqual({
      status: "incomplete",
    });
    expect(fixture.routes()).toEqual([]);
  });

  it.each([
    ["wrong inbox ID", { ...inbox(), id: otherId }, work, 1],
    ["wrong metadata object", { ...inbox(), object: "database" }, work, 1],
    ["wrong work ID", inbox(), { ...work, id: otherId }, 2],
    ["missing work schema", inbox(), schema(workId, {}), 2],
    [
      "wrong relation target",
      inbox({ 작업: { ...rel, relation: { data_source_id: otherId, database_id: workId } } }),
      work,
      2,
    ],
    ["database ID only", inbox({ 작업: { ...rel, relation: { database_id: workId } } }), work, 2],
    ["missing relation", inbox({ 작업: undefined }), work, 2],
    ["non-select kind", inbox({ 종류: { ...kind, type: "rich_text" } }), work, 2],
    ["wrong status type", inbox({ "처리 상태": status("multi_select") }), work, 2],
    [
      "missing option",
      inbox({ 종류: { ...kind, select: { options: [{ name: "답변 제출" }] } } }),
      work,
      2,
    ],
  ] as const)("stops at metadata for %s", async (_why, inboxMeta, workMeta, requests) => {
    const fixture = fixtureHttp(inboxMeta, workMeta);
    expect(await readNotionOnce(config, fixture.http)).toEqual({ status: "incomplete" });
    expect(fixture.routes()).toEqual(metaRoutes.slice(0, requests));
  });

  it.each([
    [
      "partial query",
      {
        ...list([row()]),
        request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" },
      },
    ],
    ["unknown status", { ...list([]), request_status: {} }],
    ["missing cursor", { ...list([]), has_more: true }],
    ["empty cursor", { ...list([]), has_more: true, next_cursor: " " }],
    ["cursor after end", { ...list([]), next_cursor: "stale" }],
    ["missing results", { object: "list", has_more: false, next_cursor: null }],
    ["invalid JSON", new Response("{")],
    ["partial row", list([{ id: rowId, object: "page" }])],
    [
      "incomplete projection",
      list([row({ properties: { "kind label": properties()["kind label"] } })]),
    ],
    ["permission failure", new Response("synthetic private diagnostic", { status: 403 })],
    ["redirect", Response.redirect("https://example.invalid/synthetic", 307)],
  ])("returns no counts or instructions for %s", async (_why, reply) => {
    const fixture = fixtureHttp(inbox(), work, reply);
    expect(await readNotionOnce(config, fixture.http)).toEqual({ status: "incomplete" });
    expect(fixture.routes()).toEqual([...metaRoutes, queryRoute]);
    expect(fixture.calls.every((c) => c.pinned)).toBe(true);
  });

  it.each([
    ["capped query", { ...list([]), request_status: { type: "incomplete" } }],
    ["repeated cursor", list([], "next inbox")],
    ["access revoked", new Response("private diagnostic", { status: 401 })],
    ["server timeout", new Response("private diagnostic", { status: 503 })],
  ])("discards an already-read submission on the last inbox page (%s)", async (_why, reply) => {
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([row()], "next inbox"),
      page,
      list(body),
      reply,
    );
    expect(await readNotionOnce(config, fixture.http)).toEqual({ status: "incomplete" });
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      pageRoute,
      childrenRoute,
      queryRoute,
    ]);
  });

  it.each([
    ["forbidden", new Response("private diagnostic", { status: 403 })],
    ["repeated cursor", list([], "next block")],
    [
      "bad block parent",
      list([{ ...para("foreign"), parent: { type: "page_id", page_id: otherId } }]),
    ],
    ["bad rich text", list([{ ...para(""), paragraph: { rich_text: [{}] } }])],
  ])("rejects a later children page even after all three sections (%s)", async (_why, reply) => {
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([row()]),
      page,
      list(body, "next block"),
      reply,
    );
    expect(await readNotionOnce(config, fixture.http)).toEqual({ status: "incomplete" });
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      pageRoute,
      childrenRoute,
      childrenRoute,
    ]);
  });

  it("aborts a stalled second children request with the command deadline", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    const stalled = (signal: AbortSignal) =>
      new Promise<Response>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([row()]),
      page,
      list(body, "next block"),
      stalled,
    );
    expect(await readNotionOnce(config, fixture.http)).toEqual({ status: "incomplete" });
    expect(deadline).toHaveBeenCalledWith(60_000);
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      pageRoute,
      childrenRoute,
      childrenRoute,
    ]);
  });
});

const args = ["--project", "fixture-project"];
const privateEnv = `NOTION_TOKEN=fixture-only\nNOTION_INBOX_DATA_SOURCE_ID=${inboxId}\nNOTION_WORK_DATA_SOURCE_ID=${workId}\n`;
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

async function projectFixture() {
  // Only the generated directory inside this checkout belongs to this test.
  const base = await mkdtemp(join(repoRoot, ".notion-read-test-"));
  onTestFinished(() => rm(base, { recursive: true, force: true }));
  const project = join(base, "projects", "fixture-project");
  await mkdir(project, { recursive: true });
  return { base, project, env: join(project, ".env") };
}

describe("read command", () => {
  it("uses just the named project's 0600 file; stdout contains only final counts", async () => {
    const f = await projectFixture();
    await writeFile(f.env, privateEnv, { mode: 0o600 });
    vi.stubEnv("ADDE_HOME", f.base);
    vi.stubEnv("NOTION_TOKEN", "synthetic-environment-value");
    vi.stubEnv("NOTION_WORK_DATA_SOURCE_ID", otherId);
    const fixture = fixtureHttp(inbox(), work, list([row()]), page, list(body));
    expect(await notionReadCommand(args, undefined, fixture.http)).toEqual({
      code: 0,
      message: "submitted=1 instructions_read=1 held=0 authors_observed=1 awaiting_confirmation=1",
    });
    expect(fixture.calls.every((c) => c.pinned)).toBe(true);
    expect(fixture.routes()).toEqual([...metaRoutes, queryRoute, pageRoute, childrenRoute]);
    expect(process.env.NOTION_TOKEN === "synthetic-environment-value").toBe(true);
    expect(process.env.NOTION_WORK_DATA_SOURCE_ID).toBe(otherId);
  });

  it.each([
    "missing",
    "inherited only",
    "loose permissions",
    "owner executable",
    "symlink",
    "directory",
    "linked project",
  ])("rejects %s settings before any HTTP and reveals no paths or user values", async (failure) => {
    const f = await projectFixture();
    const fixture = fixtureHttp();
    const missing = await notionReadCommand(args, f.base, fixture.http);
    if (failure === "inherited only") {
      vi.stubEnv("NOTION_TOKEN", "synthetic-environment-value");
      vi.stubEnv("NOTION_INBOX_DATA_SOURCE_ID", inboxId);
      vi.stubEnv("NOTION_WORK_DATA_SOURCE_ID", workId);
      await writeFile(f.env, "UNRELATED=fixture", { mode: 0o600 });
    } else if (failure === "symlink") {
      await writeFile(join(f.base, "target"), privateEnv, { mode: 0o600 });
      await symlink(join(f.base, "target"), f.env);
    } else if (failure === "directory") {
      await mkdir(f.env, { mode: 0o700 });
    } else if (failure !== "missing") {
      await writeFile(f.env, privateEnv, { mode: 0o600 });
      if (failure === "linked project") await symlink(f.project, join(f.base, "projects", "alias"));
      else await chmod(f.env, failure === "loose permissions" ? 0o644 : 0o700);
    }
    const result = await notionReadCommand(
      failure === "linked project" ? ["--project", "alias"] : args,
      f.base,
      fixture.http,
    );
    expect(result).toEqual(missing);
    expect(result.code).toBe(1);
    expect(result.message).toContain("미완료");
    expect(result.message).not.toContain(f.base);
    expect(fixture.routes()).toEqual([]);
  });

  it("returns the same fixed diagnostic for a failed later HTTP page", async () => {
    const f = await projectFixture();
    const fixture = fixtureHttp(
      inbox(),
      work,
      list([row()], "late"),
      page,
      list(body),
      new Error("synthetic: private URL, credential, user and page text"),
    );
    const missing = await notionReadCommand(args, f.base, fixture.http);
    await writeFile(f.env, privateEnv, { mode: 0o600 });
    expect(await notionReadCommand(args, f.base, fixture.http)).toEqual(missing);
    expect(fixture.routes()).toEqual([
      ...metaRoutes,
      queryRoute,
      pageRoute,
      childrenRoute,
      queryRoute,
    ]);
  });

  it("help and invalid arguments need neither a project nor HTTP; private arguments are not echoed", async () => {
    const fixture = fixtureHttp();
    const f = await projectFixture();
    const help = await notionReadCommand(["--help"], f.base, fixture.http);
    expect(help.code).toBe(0);
    expect(help.message).toBe("Usage: pnpm exec tsx scripts/notion-read.ts --project <name>");
    for (const invalid of [
      [],
      ["--project"],
      ["--project", "../outside"],
      [...args, "--token", "fixture-only"],
      ["--token", "fixture-only"],
    ]) {
      expect(await notionReadCommand(invalid, f.base, fixture.http)).toEqual({
        code: 2,
        message: help.message,
      });
    }
    expect(fixture.routes()).toEqual([]);
  });

  it("the complete CLI import graph reaches only the reader, response parser and shared paths", async () => {
    const pending = ["scripts/notion-read.ts"];
    const visited = new Set<string>();
    const builtins = [
      "node:fs",
      "node:fs/promises",
      "node:path",
      "node:os",
      "node:url",
      "node:util",
    ];
    const allowed = [
      "scripts/notion-read.ts",
      "src/pilot/notion-orca/read.ts",
      "src/pilot/notion-orca/read-response.ts",
      "src/shared/paths.ts",
    ];
    for (const file of pending) {
      if (visited.has(file)) continue;
      expect(allowed).toContain(file);
      visited.add(file);
      const source = await readFile(join(repoRoot, file), "utf8");
      expect(source).not.toMatch(/\b(?:import|require|process\.getBuiltinModule)\s*\(/);
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (fileName.startsWith("."))
          pending.push(
            relative(repoRoot, resolve(repoRoot, dirname(file), fileName.replace(/\.js$/, ".ts"))),
          );
        else expect(builtins).toContain(fileName);
      }
    }
    expect([...visited].sort()).toEqual(allowed.sort());
  });
});
