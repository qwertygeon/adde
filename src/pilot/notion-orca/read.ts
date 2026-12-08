import {
  dataSourceSchema,
  inboxFields,
  listItems,
  notionId,
  object,
  pageFromSource,
  readInstruction,
  requireValue,
  submittedRequest,
  type JsonObject,
  type ReadInstruction,
} from "./read-response.js";

export interface NotionReadConfig {
  token: string;
  inboxId: string;
  workId: string;
}

export interface ReadCounts {
  submitted: number;
  instructionsRead: number;
  held: number;
  authorsObserved: number;
  awaitingConfirmation: number;
}

export interface ReadSubmission {
  submissionId: string;
  pageId: string;
  instruction: ReadInstruction;
}

export type NotionReadResult =
  | { status: "complete"; counts: ReadCounts; instructions: ReadSubmission[] }
  | { status: "incomplete" };

type CompleteRead = Extract<NotionReadResult, { status: "complete" }>;
const api = "https://api.notion.com/v1/";

async function readJson(request: Promise<Response>): Promise<unknown> {
  const response = await request;
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel();
    throw new Error("Notion read failed");
  }
  return response.json();
}

export function createNotionReadClient(config: NotionReadConfig, http: typeof fetch = fetch) {
  const inboxId = notionId(config.inboxId);
  const workId = notionId(config.workId);
  const token = config.token;
  requireValue(
    inboxId && workId && inboxId !== workId && typeof token === "string" && /^[!-~]+$/.test(token),
  );
  const signal = AbortSignal.timeout(60_000);
  const options = {
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": "2026-12-01",
      "Content-Type": "application/json",
    },
    redirect: "error",
    credentials: "omit",
    signal,
  } as const;
  const get = (path: string, params?: URLSearchParams) => {
    const url = new URL(path, api);
    requireValue(url.href.startsWith(api) && !url.username && !url.password && !url.search);
    if (params) url.search = params.toString();
    return readJson(http(url, { ...options, method: "GET" }));
  };
  const queryInbox = (params: URLSearchParams, filter: JsonObject, cursor?: string) => {
    const url = new URL(`data_sources/${inboxId}/query`, api);
    url.search = params.toString();
    return readJson(
      http(url, {
        ...options,
        method: "POST",
        body: JSON.stringify({
          result_type: "page",
          archive_status: "active",
          filter,
          start_cursor: cursor,
        }),
      }),
    );
  };
  return { inboxId, workId, signal, get, queryInbox };
}

/** One shared submission reader for the ordinary read and the scoped trial preflight. */
export async function readNotionWithClient(
  { inboxId, workId, signal, get, queryInbox }: ReturnType<typeof createNotionReadClient>,
  target?: {
    submissionId: string;
    pageId: string;
    observeBlock: (block: JsonObject, inInstruction: boolean) => void;
  },
): Promise<CompleteRead> {
  const inboxSchema = dataSourceSchema(await get(`data_sources/${inboxId}`), inboxId);
  const workSchema = dataSourceSchema(await get(`data_sources/${workId}`), workId);
  const fields = inboxFields(inboxSchema.properties, workId);
  const query = new URLSearchParams();
  // Notion returns encoded IDs. URLSearchParams encodes the values on serialization.
  for (const field of Object.values(fields)) {
    query.append("filter_properties", decodeURIComponent(field.id));
  }
  const filter = {
    and: [
      { property: fields.kind.id, select: { equals: "실행 요청" } },
      { property: fields.status.id, [fields.status.type]: { equals: "제출됨" } },
    ],
  };
  let rows: AsyncIterable<unknown> | unknown[] = listItems((cursor) =>
    queryInbox(query, filter, cursor),
  );
  if (target) {
    let match: unknown;
    for await (const row of rows) {
      const id = notionId(object(row).id);
      requireValue(id);
      if (id !== target.submissionId) continue;
      requireValue(match === undefined);
      match = row;
    }
    const listed =
      match === undefined ? undefined : pageFromSource(match, inboxId, target.submissionId);
    rows =
      listed &&
      !listed.unavailable &&
      submittedRequest(listed.page, fields)?.pageId === target.pageId
        ? [await get(`pages/${target.submissionId}`, query)]
        : [];
  }

  const submissions = new Set<string>();
  const instructions: ReadSubmission[] = [];
  let authorsObserved = 0;
  for await (const row of rows) {
    const inboxPage = pageFromSource(row, inboxId, target?.submissionId);
    if (!inboxPage) continue;
    const request = submittedRequest(inboxPage.page, fields);
    if (!request) continue;
    requireValue(!submissions.has(inboxPage.id));
    submissions.add(inboxPage.id);
    if (request.authorObserved) authorsObserved++;
    const pageId = request.pageId;
    if (inboxPage.unavailable || !pageId) continue;
    if (target && (inboxPage.id !== target.submissionId || pageId !== target.pageId)) continue;
    const params = new URLSearchParams({
      filter_properties: decodeURIComponent(workSchema.titleId),
    });
    const workPage = pageFromSource(await get(`pages/${pageId}`, params), workId, pageId);
    if (!workPage || workPage.unavailable) continue;
    const blocks = listItems((cursor) => {
      const params =
        cursor === undefined ? undefined : new URLSearchParams({ start_cursor: cursor });
      return get(`blocks/${pageId}/children`, params);
    });
    const instruction = await readInstruction(blocks, pageId, target?.observeBlock);
    if (instruction) instructions.push({ submissionId: inboxPage.id, pageId, instruction });
  }
  signal.throwIfAborted();
  const submitted = submissions.size;
  return {
    status: "complete",
    instructions,
    counts: {
      submitted,
      instructionsRead: instructions.length,
      held: submitted - instructions.length,
      authorsObserved,
      awaitingConfirmation: submitted,
    },
  };
}

/** A single read. The only POST is the configured inbox query. Never return partial counts. */
export async function readNotionOnce(
  config: NotionReadConfig,
  http: typeof fetch = fetch,
): Promise<NotionReadResult> {
  try {
    return await readNotionWithClient(createNotionReadClient(config, http));
  } catch {
    // Network errors and malformed remote data may carry request URLs or private text.
    return { status: "incomplete" };
  }
}
