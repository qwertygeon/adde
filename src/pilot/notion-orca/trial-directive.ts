import { isDeepStrictEqual as same } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { createNotionReadClient, type NotionReadConfig } from "./read.js";
import {
  dataSourceSchema,
  inboxFields,
  listItems,
  notionId,
  object,
  pageFromSource,
  propertyValue,
  requireValue,
  submittedRequest,
  type JsonObject,
} from "./read-response.js";
import { inboxCopyField, verifyTrialSubmitter } from "./trial-answer.js";
import { isDirectChild, plainText, sectionParagraph, utcMillis } from "./trial-readiness.js";
import { paragraphState, type NotionTrialPublication } from "./trial-publish.js";
import {
  localTrialContinuation,
  type CompletedTrialConversation,
  type ContinuationLookup,
  type TrialContinuationHost,
  type TrialDirective,
  type ContinuationStatus,
} from "./trial-continuation.js";
export interface DirectiveTarget {
  publication: NotionTrialPublication;
  text: string;
  resultVersion: number;
}
function directiveFields(p: JsonObject, workId: string) {
  const fields = {
    ...inboxFields(p, workId, "추가 지시"),
    text: inboxCopyField(p, "지시 사본", "rich_text"),
    block: inboxCopyField(p, "대상 결과 문단", "rich_text"),
    version: inboxCopyField(p, "대상 결과 버전", "number"),
    instruction: inboxCopyField(p, "대상 지시 버전", "number"),
  };
  requireValue(new Set(Object.values(fields).map((v) => v.id)).size === Object.keys(fields).length);
  return fields;
}
function directiveRow(
  item: unknown,
  fields: ReturnType<typeof directiveFields>,
  target: DirectiveTarget,
  expectedId?: string,
) {
  const { binding, workSourceId, inboxId, resultBlockId, attempt } = target.publication;
  const found = pageFromSource(item, inboxId, expectedId);
  if (
    !found ||
    found.unavailable ||
    [binding.submissionId, binding.pageId, resultBlockId, workSourceId].includes(found.id)
  )
    return;
  const { page, id } = found;
  if (submittedRequest(page, fields, "추가 지시")?.pageId !== binding.pageId) return;
  const text = plainText(propertyValue(page, fields.text)),
    block = notionId(plainText(propertyValue(page, fields.block)));
  if (
    !text?.trim() ||
    text.length > 2000 ||
    block !== resultBlockId ||
    propertyValue(page, fields.version).number !== target.resultVersion ||
    propertyValue(page, fields.instruction).number !== attempt.instructionVersion
  )
    return;
  const author = object(page.created_by),
    editor = object(page.last_edited_by),
    authorId = notionId(author.id),
    editorId = notionId(editor.id);
  const createdAt = page.created_time,
    editedAt = page.last_edited_time;
  if (
    author.object !== "user" ||
    editor.object !== "user" ||
    !authorId ||
    !editorId ||
    typeof createdAt !== "string" ||
    typeof editedAt !== "string"
  )
    return;
  try {
    if (utcMillis(editedAt) < utcMillis(createdAt)) return;
  } catch {
    return;
  }
  return {
    submissionId: id,
    pageId: binding.pageId,
    text,
    resultBlockId: block,
    resultVersion: target.resultVersion,
    instructionVersion: attempt.instructionVersion,
    createdAt,
    editedAt,
    authorId,
    editorId,
    authorType: author.type,
  };
}
async function verifyCurrentResult(
  client: ReturnType<typeof createNotionReadClient>,
  target: DirectiveTarget,
) {
  const p = target.publication;
  const page = pageFromSource(
    await client.get("pages/" + p.binding.pageId),
    client.workId,
    p.binding.pageId,
  );
  requireValue(page && !page.unavailable);
  const blocks: JsonObject[] = [];
  const seen = new Set<string>();
  for await (const item of listItems((cursor) =>
    client.get(
      "blocks/" + p.binding.pageId + "/children",
      new URLSearchParams(cursor ? { start_cursor: cursor } : {}),
    ),
  )) {
    const block = object(item),
      id = notionId(block.id);
    requireValue(
      block.object === "block" &&
        typeof block.type === "string" &&
        id &&
        !seen.has(id) &&
        isDirectChild(block.parent, p.binding.pageId) &&
        block.in_trash === false &&
        (block.archived === undefined || block.archived === false),
    );
    seen.add(id);
    blocks.push(block);
  }
  const listed = sectionParagraph(blocks, p.binding.pageId, "결과", p.resultBlockId),
    direct = object(await client.get("blocks/" + p.resultBlockId));
  requireValue(
    listed &&
      [listed, direct].every(
        (b) => paragraphState(b, p.binding.pageId, p.resultBlockId, target.text) === "matches",
      ) &&
      listed.last_edited_time === direct.last_edited_time,
  );
  const since = utcMillis(direct.last_edited_time);
  client.signal.throwIfAborted();
  return since;
}
export async function readTrialDirectives(
  config: NotionReadConfig,
  target: DirectiveTarget,
  http: typeof fetch = fetch,
  verifyPending = false,
): Promise<TrialDirective[] | undefined> {
  try {
    const pinned = structuredClone(target),
      { publication: p } = pinned,
      client = createNotionReadClient(config, (url, init) =>
        http(url, { ...init, cache: "no-store" }),
      );
    requireValue(p.inboxId === client.inboxId && p.workSourceId === client.workId);
    const schema = dataSourceSchema(
        await client.get("data_sources/" + client.inboxId),
        client.inboxId,
      ),
      fields = directiveFields(schema.properties, client.workId);
    const params = new URLSearchParams();
    for (const v of Object.values(fields))
      params.append("filter_properties", decodeURIComponent(v.id));
    const filter = {
      and: [
        { property: fields.kind.id, select: { equals: "추가 지시" } },
        { property: fields.status.id, [fields.status.type]: { equals: "제출됨" } },
        { property: fields.work.id, relation: { contains: p.binding.pageId } },
      ],
    };
    const rows = [],
      seen = new Set<string>();
    for await (const item of listItems((cursor) => client.queryInbox(params, filter, cursor))) {
      const id = notionId(object(item).id);
      requireValue(id && !seen.has(id));
      seen.add(id);
      const row = directiveRow(item, fields, pinned);
      if (row) rows.push(row);
    }
    const copies: TrialDirective[] = [];
    for (const row of rows) {
      const submitter = await verifyTrialSubmitter(client, row, p.binding.authorizedUserId);
      if (!submitter) continue;
      const latest = directiveRow(
        await client.get("pages/" + row.submissionId, params),
        fields,
        pinned,
        row.submissionId,
      );
      requireValue(same(latest, row));
      copies.push({
        kind: "추가 지시",
        submissionId: row.submissionId,
        pageId: row.pageId,
        resultBlockId: row.resultBlockId,
        resultVersion: row.resultVersion,
        instructionVersion: row.instructionVersion,
        text: row.text,
        createdAt: row.createdAt,
        editedAt: row.editedAt,
        submitter,
      });
    }
    if (copies.length === 0 && !verifyPending) {
      client.signal.throwIfAborted();
      return [];
    }
    const since = await verifyCurrentResult(client, pinned);
    return copies
      .filter((c) => utcMillis(c.createdAt) >= since)
      .sort(
        (a, b) =>
          utcMillis(a.createdAt) - utcMillis(b.createdAt) ||
          a.submissionId.localeCompare(b.submissionId),
      );
  } catch {
    return;
  }
}
export async function receiveTrialDirectives(
  db: DatabaseSync,
  config: NotionReadConfig,
  target: DirectiveTarget,
  origin: CompletedTrialConversation | undefined,
  host: TrialContinuationHost | ContinuationLookup,
  http: typeof fetch = fetch,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS notion_trial_directive_intake(submission TEXT PRIMARY KEY, target TEXT NOT NULL, copy TEXT NOT NULL, disposition TEXT) STRICT",
  );
  const canonical = JSON.stringify(target);
  if (
    origin &&
    (origin.pageId !== target.publication.binding.pageId ||
      origin.ownerId !== target.publication.binding.authorizedUserId ||
      origin.requestId !== target.publication.binding.submissionId ||
      !same(origin.attempt, target.publication.attempt) ||
      !same(origin.receipt, target.publication.receipt) ||
      origin.result.blockId !== target.publication.resultBlockId ||
      origin.result.version !== target.resultVersion ||
      origin.result.text !== target.text)
  )
    return { status: "held" } as const;
  const conflicting = { status: "held", reason: "conflicting-submission" } as const;
  const conflictRecord = JSON.stringify(conflicting);
  const pending = () =>
    db
      .prepare(
        "SELECT submission,copy,disposition FROM notion_trial_directive_intake WHERE target=? ORDER BY julianday(json_extract(copy,'$.createdAt')), submission",
      )
      .all(canonical);
  const copies = await readTrialDirectives(config, target, http, pending().length > 0);
  if (!copies) return { status: "incomplete" } as const;
  const advance = origin ? localTrialContinuation(db, origin) : undefined;
  const dispositions: ContinuationStatus[] = [];
  for (const copy of copies) {
    const encoded = JSON.stringify(copy);
    db.prepare("INSERT OR IGNORE INTO notion_trial_directive_intake VALUES(?,?,?,NULL)").run(
      copy.submissionId,
      canonical,
      encoded,
    );
    const saved = db
      .prepare("SELECT target,copy FROM notion_trial_directive_intake WHERE submission=?")
      .get(copy.submissionId);
    if (saved?.target !== canonical) dispositions.push(conflicting);
    else if (saved.copy !== encoded)
      db.prepare(
        `UPDATE notion_trial_directive_intake SET disposition=? WHERE submission=? AND target=?
        AND (disposition IS NULL OR json_extract(disposition,'$.status') != 'reported')`,
      ).run(conflictRecord, copy.submissionId, canonical);
  }
  const receiving: TrialContinuationHost | ContinuationLookup =
    "acceptIfCurrent" in host
      ? {
          locate: (where) => host.locate(where),
          input: (id) => host.input(id),
          report: (input) => host.report(input),
          unconsumedAt: (ticket) => host.unconsumedAt(ticket),
          async acceptIfCurrent(ticket, body) {
            const since = await verifyCurrentResult(
              createNotionReadClient(config, (url, init) =>
                http(url, { ...init, cache: "no-store" }),
              ),
              target,
            );
            const row = db
              .prepare(
                "SELECT copy,disposition FROM notion_trial_directive_intake WHERE submission=? AND target=?",
              )
              .get(ticket.submissionId, canonical);
            requireValue(
              typeof row?.copy === "string" &&
                row.disposition !== conflictRecord &&
                utcMillis(JSON.parse(row.copy).createdAt) >= since,
            );
            return host.acceptIfCurrent(ticket, body);
          },
        }
      : host;
  const queued = pending();
  for (const saved of queued) {
    if (saved.disposition === conflictRecord) {
      dispositions.push(conflicting);
      continue;
    }
    const copy: TrialDirective = JSON.parse(String(saved.copy));
    const state = advance
      ? await advance(copy, receiving)
      : ({
          status: "cannot-resume-original",
          missing: "identity",
          next: "offer-new-conversation",
        } as const);
    db.prepare(
      "UPDATE notion_trial_directive_intake SET disposition=? WHERE submission=? AND copy=? AND target=? AND (disposition IS NULL OR (json_extract(disposition,'$.status')!='reported' AND disposition!=?))",
    ).run(JSON.stringify(state), copy.submissionId, String(saved.copy), canonical, conflictRecord);
    dispositions.push(state);
  }
  return { status: "directives-checked", count: queued.length, dispositions } as const;
}
