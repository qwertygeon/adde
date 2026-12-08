import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { trialQuestionKey, trialScopeAnswer } from "./orca.js";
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
import { createNotionReadClient, type NotionReadConfig } from "./read.js";
import type { TrialQuestionTarget } from "./trial-publish.js";
import {
  directTrialConfirmation,
  plainText,
  readOpenQuestionEdit,
  utcMillis,
} from "./trial-readiness.js";

export { trialScopeAnswer };
const pageId = z.string().refine((value) => notionId(value) === value);
export const trialAnswerSchema = z
  .object({
    submissionId: pageId,
    pageId,
    questionKey: z.string().min(1),
    version: z.literal(1),
    text: z.literal(trialScopeAnswer),
    createdAt: z.string(),
    editedAt: z.string(),
    confirmation: z
      .object({
        commentId: pageId,
        submissionId: pageId,
        userId: pageId,
        createdAt: z.iso.datetime(),
        rowAuthorId: pageId,
        rowEditorId: pageId,
        questionBlockId: pageId,
        questionEditedAt: z.iso.datetime(),
      })
      .strict()
      .optional(),
    submitter: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("person"), userId: pageId }).strict(),
      z
        .object({
          kind: z.literal("confirmed-bot"),
          botId: pageId,
          userId: pageId,
          commentId: pageId,
        })
        .strict(),
    ]),
  })
  .strict();
export type TrialAnswer = z.infer<typeof trialAnswerSchema>;
export type TrialAnswerRead =
  { status: "waiting" | "incomplete" } | { status: "verified"; answer: TrialAnswer };

export function matchesTrialAnswer(answer: TrialAnswer, target: TrialQuestionTarget): boolean {
  const { binding, question } = target;
  if (
    answer.pageId !== binding.pageId ||
    answer.questionKey !== question.key ||
    answer.version !== question.version ||
    [binding.pageId, binding.submissionId].includes(answer.submissionId) ||
    answer.submitter.userId !== binding.authorizedUserId ||
    utcMillis(answer.editedAt) < utcMillis(answer.createdAt)
  )
    return false;
  const signer = answer.submitter,
    proof = answer.confirmation;
  if (
    signer.kind === "confirmed-bot" &&
    (signer.botId === signer.userId || signer.commentId === target.confirmationCommentId)
  )
    return false;
  if (binding.answerConfirmation === undefined)
    return (
      !proof &&
      (signer.kind !== "person" || utcMillis(answer.editedAt) === utcMillis(answer.createdAt))
    );
  if (binding.answerConfirmation !== "direct-comment" || !proof) return false;
  return (
    question.pageId === binding.pageId &&
    question.key === trialQuestionKey(target.attempt) &&
    target.receipt.dispatchKey === target.attempt.dispatchKey &&
    isDeepStrictEqual(question.worker.binding, target.attempt) &&
    isDeepStrictEqual(question.worker.receipt, target.receipt) &&
    proof.userId === signer.userId &&
    proof.submissionId === answer.submissionId &&
    proof.questionBlockId === target.questionBlockId &&
    proof.commentId !== target.confirmationCommentId &&
    utcMillis(proof.createdAt) >
      Math.max(utcMillis(proof.questionEditedAt), utcMillis(answer.editedAt)) &&
    utcMillis(proof.createdAt) >= utcMillis(binding.confirmationNotBefore) &&
    (signer.kind === "person"
      ? proof.rowAuthorId === signer.userId && proof.rowEditorId === signer.userId
      : proof.rowAuthorId === signer.botId && proof.commentId === signer.commentId)
  );
}

export function inboxCopyField(properties: JsonObject, name: string, type: string) {
  const prop = object(properties[name]);
  requireValue(prop.type === type && typeof prop.id === "string" && prop.id.length > 0);
  object(prop[type]);
  return { id: prop.id, type };
}

function answerFields(properties: JsonObject, workId: string) {
  const common = inboxFields(properties, workId, "답변 제출");
  const fields = {
    ...common,
    key: inboxCopyField(properties, "대상 질문 키", "rich_text"),
    version: inboxCopyField(properties, "대상 질문 버전", "number"),
    answer: inboxCopyField(properties, "답변 사본", "rich_text"),
  };
  requireValue(new Set(Object.values(fields).map((p) => p.id)).size === Object.keys(fields).length);
  return fields;
}

function copyFromRow(
  row: unknown,
  fields: ReturnType<typeof answerFields>,
  target: TrialQuestionTarget,
  expectedId?: string,
) {
  const found = pageFromSource(row, target.inboxId, expectedId);
  if (
    !found ||
    found.unavailable ||
    found.id === target.binding.submissionId ||
    found.id === target.binding.pageId
  )
    return;
  const { page } = found;
  if (
    submittedRequest(page, fields, "답변 제출")?.pageId !== target.binding.pageId ||
    plainText(propertyValue(page, fields.key)) !== target.question.key ||
    propertyValue(page, fields.version).number !== target.question.version ||
    plainText(propertyValue(page, fields.answer)) !== trialScopeAnswer
  )
    return;
  const author = object(page.created_by);
  const authorId = notionId(author.id);
  if (author.object !== "user" || !authorId) return;
  const editor = object(page.last_edited_by);
  const editorId = notionId(editor.id);
  if (editor.object !== "user" || !editorId) return;
  const createdAt = page.created_time,
    editedAt = page.last_edited_time;
  requireValue(
    typeof createdAt === "string" &&
      typeof editedAt === "string" &&
      utcMillis(editedAt) >= utcMillis(createdAt),
  );
  return {
    submissionId: found.id,
    pageId: target.binding.pageId,
    questionKey: target.question.key,
    version: target.question.version,
    text: trialScopeAnswer,
    createdAt,
    editedAt,
    authorId,
    editorId,
    authorType: author.type,
    editorType: editor.type,
  } as const;
}

type Copy = NonNullable<ReturnType<typeof copyFromRow>>;

type SubmissionAuthor = Pick<
  Copy,
  "authorId" | "editorId" | "createdAt" | "editedAt" | "authorType" | "submissionId"
> & { text: string };
async function submissionAuthorKind(
  client: ReturnType<typeof createNotionReadClient>,
  row: SubmissionAuthor,
  userId: string,
) {
  const author = object(await client.get(`users/${row.authorId}`));
  requireValue(
    author.object === "user" &&
      notionId(author.id) === row.authorId &&
      (row.authorType === undefined || row.authorType === author.type),
  );
  if (author.type === "person") {
    if (row.authorId === userId && row.editorId === userId) return "person" as const;
    return;
  }
  if (author.type === "bot" && row.authorId !== userId) return "bot" as const;
}
export async function verifyTrialSubmitter(
  client: ReturnType<typeof createNotionReadClient>,
  row: SubmissionAuthor,
  userId: string,
): Promise<TrialAnswer["submitter"] | undefined> {
  const kind = await submissionAuthorKind(client, row, userId);
  if (kind === "person")
    return utcMillis(row.createdAt) === utcMillis(row.editedAt) ? { kind, userId } : undefined;
  if (kind !== "bot") return;
  const confirmation = await directTrialConfirmation(
    client,
    row.submissionId,
    userId,
    row.text,
    utcMillis(row.editedAt),
    utcMillis(row.createdAt),
  );
  if (confirmation)
    return {
      kind: "confirmed-bot",
      botId: row.authorId,
      userId,
      commentId: confirmation.commentId,
    };
}

async function strictConfirmation(
  client: ReturnType<typeof createNotionReadClient>,
  row: Copy,
  target: TrialQuestionTarget,
) {
  const userId = target.binding.authorizedUserId,
    kind = await submissionAuthorKind(client, row, userId);
  if (!kind || (kind === "person" && row.editorType !== undefined && row.editorType !== "person"))
    return;
  const questionEditedAt = await readOpenQuestionEdit(client, target);
  requireValue(questionEditedAt);
  const comment = await directTrialConfirmation(
    client,
    row.submissionId,
    userId,
    row.text,
    Math.max(utcMillis(row.editedAt), utcMillis(questionEditedAt)),
    utcMillis(target.binding.confirmationNotBefore),
  );
  if (!comment) return;
  const submitter: TrialAnswer["submitter"] =
    kind === "person"
      ? { kind, userId }
      : { kind: "confirmed-bot", botId: row.authorId, userId, commentId: comment.commentId };
  return {
    submitter,
    confirmation: {
      ...comment,
      rowAuthorId: row.authorId,
      rowEditorId: row.editorId,
      questionBlockId: target.questionBlockId,
      questionEditedAt,
    },
  };
}

/** A complete query followed by direct reads of the authorized row and the original question. */
export async function readTrialAnswer(
  config: NotionReadConfig,
  input: TrialQuestionTarget,
  http: typeof fetch = fetch,
  expected?: TrialAnswer,
): Promise<TrialAnswerRead> {
  try {
    const target = structuredClone(input);
    const client = createNotionReadClient(config, (url, init) =>
      http(url, { ...init, cache: "no-store" }),
    );
    requireValue(
      client.inboxId === target.inboxId &&
        client.workId === target.workSourceId &&
        target.binding.pageId === target.question.pageId,
    );
    const schema = dataSourceSchema(
      await client.get(`data_sources/${client.inboxId}`),
      client.inboxId,
    );
    const fields = answerFields(schema.properties, client.workId);
    const params = new URLSearchParams();
    for (const prop of Object.values(fields))
      params.append("filter_properties", decodeURIComponent(prop.id));
    const filter = {
      and: [
        { property: fields.kind.id, select: { equals: "답변 제출" } },
        { property: fields.status.id, [fields.status.type]: { equals: "제출됨" } },
        { property: fields.work.id, relation: { contains: target.binding.pageId } },
      ],
    };
    const candidates: Copy[] = [];
    const seen = new Set<string>();
    for await (const item of listItems((cursor) => client.queryInbox(params, filter, cursor))) {
      const id = notionId(object(item).id);
      requireValue(id && !seen.has(id));
      seen.add(id);
      if (expected && id !== expected.submissionId) continue;
      const row = copyFromRow(item, fields, target);
      if (row) candidates.push(row);
    }
    candidates.sort(
      (a, b) =>
        utcMillis(a.createdAt) - utcMillis(b.createdAt) ||
        a.submissionId.localeCompare(b.submissionId),
    );
    for (const row of candidates) {
      const strict = target.binding.answerConfirmation === "direct-comment";
      const checked = strict ? await strictConfirmation(client, row, target) : undefined;
      const submitter = strict
        ? checked?.submitter
        : await verifyTrialSubmitter(client, row, target.binding.authorizedUserId);
      if (!submitter) continue;
      const latest = copyFromRow(
        await client.get(`pages/${row.submissionId}`, params),
        fields,
        target,
        row.submissionId,
      );
      if (!isDeepStrictEqual(row, latest)) return { status: "incomplete" };
      const questionEdit = await readOpenQuestionEdit(client, target);
      if (!questionEdit) return { status: "incomplete" };
      if (
        checked
          ? checked.confirmation.questionEditedAt !== questionEdit
          : utcMillis(row.createdAt) < utcMillis(questionEdit)
      )
        continue;
      const answer = trialAnswerSchema.parse({
        submissionId: row.submissionId,
        pageId: row.pageId,
        questionKey: row.questionKey,
        version: row.version,
        text: row.text,
        createdAt: row.createdAt,
        editedAt: row.editedAt,
        submitter,
        ...(checked && { confirmation: checked.confirmation }),
      });
      if (matchesTrialAnswer(answer, target) && (!expected || isDeepStrictEqual(answer, expected)))
        return { status: "verified", answer };
    }
    client.signal.throwIfAborted();
    return { status: "waiting" };
  } catch {
    return { status: "incomplete" };
  }
}
