import { isDeepStrictEqual } from "node:util";
import {
  listItems,
  notionId,
  object,
  pageFromSource,
  requireValue,
  richText,
  type JsonObject,
  type ReadInstruction,
} from "./read-response.js";
import { createNotionReadClient, readNotionWithClient, type NotionReadConfig } from "./read.js";
import type { TrialQuestionTarget } from "./trial-publish.js";

export const trialConfirmationText = "이 제출의 두 파일 비교 실행을 확인합니다.";

export interface NotionTrialBinding {
  submissionId: string;
  pageId: string;
  authorizedUserId: string;
  instruction: ReadInstruction;
  /** The UTC time at which the controller first bound this snapshot for confirmation. */
  confirmationNotBefore: string;
  answerConfirmation?: "direct-comment" | undefined;
}

export interface ReadyTrial {
  status: "ready";
  resultBlockId: string;
  confirmationCommentId: string;
  questionBlockId?: string | undefined;
}

export type ConfirmationWaitReason = "confirmation-required" | "confirmation-text-mismatch";

export type TrialHold<Reason extends string> = {
  status: "held";
  reason: Reason;
  /** Distinct eligible nonmatching comments in the current complete read. */
  mismatchCount?: number | undefined;
};

export type NotionTrialReadiness =
  | ReadyTrial
  | TrialHold<"binding-mismatch" | "unavailable-result-block" | ConfirmationWaitReason>
  | { status: "incomplete" };

export function isConfirmationWait(
  result: NotionTrialReadiness,
): result is TrialHold<ConfirmationWaitReason> {
  return (
    result.status === "held" &&
    (result.reason === "confirmation-required" || result.reason === "confirmation-text-mismatch")
  );
}

/** Project a hold into the fields safe for CLI output, including historical holds without a count. */
export function publicTrialHold<Reason extends string>(result: TrialHold<Reason>) {
  const { status, reason, mismatchCount } = result;
  if (
    reason === "confirmation-text-mismatch" &&
    typeof mismatchCount === "number" &&
    Number.isSafeInteger(mismatchCount) &&
    mismatchCount > 0
  )
    return { status, reason, mismatchCount };
  return { status, reason };
}

export function utcMillis(value: unknown): number {
  requireValue(typeof value === "string");
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  requireValue(parts);
  const canonical = `${parts[1]}.${(parts[2] ?? "").padEnd(3, "0")}Z`;
  const time = Date.parse(canonical);
  requireValue(Number.isFinite(time) && new Date(time).toISOString() === canonical);
  return time;
}

export function isDirectChild(parent: unknown, pageId: string): boolean {
  const value = object(parent);
  const type = value.type;
  return (type === "page_id" || type === "block_id") && notionId(value[type]) === pageId;
}

export function sectionParagraph(
  blocks: JsonObject[],
  pageId: string,
  title: "결과" | "열린 질문",
  publishedResultId?: string,
): JsonObject | undefined {
  let heading: JsonObject | undefined;
  let inSection = false;
  const children: JsonObject[] = [];
  for (const block of blocks) {
    if (block.type === "heading_1" || block.type === "heading_2") {
      inSection = block.type === "heading_2" && richText(block.heading_2).trim() === title;
      if (inSection) {
        if (heading) return;
        heading = block;
      }
    } else if (inSection) {
      children.push(block);
    }
  }
  const child = children[0];
  if (title === "열린 질문" && (!heading?.parent || !child?.parent)) return;
  if (
    !heading ||
    heading.has_children !== false ||
    !isDirectChild(heading.parent, pageId) ||
    children.length !== 1 ||
    !child ||
    child.type !== "paragraph" ||
    child.has_children !== false ||
    !isDirectChild(child.parent, pageId) ||
    (title === "결과" &&
      richText(child.paragraph) !== "" &&
      (!publishedResultId || notionId(child.id) !== publishedResultId))
  ) {
    return;
  }
  const id = notionId(child.id);
  if (id && blocks.every((block) => block === child || notionId(block.id) !== id)) return child;
}

export type ParagraphState = "empty" | "matches" | "occupied" | "unavailable";

const plainAnnotations = {
  bold: false,
  italic: false,
  strikethrough: false,
  underline: false,
  code: false,
  color: "default",
};

export function paragraphState(
  block: JsonObject,
  pageId: string,
  blockId: string,
  text: string,
): ParagraphState {
  const parent = object(block.parent);
  const parentType = parent.type;
  if (
    block.object !== "block" ||
    notionId(block.id) !== blockId ||
    block.type !== "paragraph" ||
    block.in_trash !== false ||
    block.has_children !== false ||
    (parentType !== "page_id" && parentType !== "block_id") ||
    notionId(parent[parentType]) !== pageId
  )
    return "unavailable";

  const paragraph = object(block.paragraph);
  const runs: unknown = paragraph.rich_text;
  requireValue(Array.isArray(runs));
  if (runs.length === 0) return "empty";
  if (
    richText(paragraph) === text &&
    runs.every((value: unknown) => {
      const run = object(value);
      return (
        run.type === "text" &&
        run.href == null &&
        isDeepStrictEqual(run.annotations, plainAnnotations) &&
        object(run.text).link == null &&
        object(run.text).content === run.plain_text
      );
    })
  )
    return "matches";
  return "occupied";
}

/** Recheck the exact published question and use its Notion timestamp for the answer snapshot. */
export async function readOpenQuestionEdit(
  client: ReturnType<typeof createNotionReadClient>,
  target: TrialQuestionTarget,
): Promise<string | undefined> {
  const { pageId } = target.binding;
  requireValue(
    notionId(pageId) === pageId && notionId(target.questionBlockId) === target.questionBlockId,
  );
  const work = pageFromSource(await client.get(`pages/${pageId}`), client.workId, pageId);
  if (!work || work.unavailable) return;
  const block = object(await client.get(`blocks/${target.questionBlockId}`));
  client.signal.throwIfAborted();
  if (
    paragraphState(
      block,
      target.binding.pageId,
      target.questionBlockId,
      target.question.worker.question,
    ) !== "matches"
  )
    return;
  requireValue(typeof block.last_edited_time === "string");
  return block.last_edited_time;
}

export function plainText(value: unknown): string | undefined {
  const record = object(value);
  if (record.has_more !== undefined && record.has_more !== false) return;
  const result = richText(record);
  return (record.rich_text as unknown[]).every((item) => {
    const run = object(item);
    if (run.type !== "text" || run.href != null) return false;
    const text = object(run.text);
    return text.link == null && text.content === run.plain_text;
  })
    ? result
    : undefined;
}

function freshPlainComment(comment: JsonObject, text: string, lastEdit: number, notBefore: number) {
  if (plainText(comment) !== text) return false;
  const createdAt = utcMillis(comment.created_time);
  const editedAt = utcMillis(comment.last_edited_time);
  return createdAt > lastEdit && createdAt >= notBefore && createdAt === editedAt;
}

export async function directTrialConfirmation(
  client: ReturnType<typeof createNotionReadClient>,
  submissionId: string,
  userId: string,
  expectedText: string,
  lastEdit: number,
  notBefore: number,
  onTextMismatch?: (count: number) => void,
): Promise<
  { commentId: string; submissionId: string; userId: string; createdAt: string } | undefined
> {
  const comments = listItems((cursor) => {
    const params = new URLSearchParams({ block_id: submissionId });
    if (cursor !== undefined) params.set("start_cursor", cursor);
    return client.get("comments", params);
  });
  const confirmations = [];
  let mismatchCount = 0;
  const seen = new Set<string>();
  for await (const item of comments) {
    const comment = object(item);
    const id = notionId(comment.id);
    requireValue(comment.object === "comment" && id && !seen.has(id));
    seen.add(id);
    if (
      comment.in_trash === true ||
      comment.is_archived === true ||
      !isDirectChild(comment.parent, submissionId)
    )
      continue;
    const author = object(comment.created_by);
    if (
      author.object !== "user" ||
      notionId(author.id) !== userId ||
      (author.type !== undefined && author.type !== "person")
    ) {
      continue;
    }
    const text = richText(comment);
    if (text !== expectedText) {
      if (onTextMismatch && text.length) {
        try {
          if (freshPlainComment(comment, text, lastEdit, notBefore)) mismatchCount++;
        } catch {
          // An unrelated malformed comment cannot establish a mismatch or mask an exact confirmation.
        }
      }
      continue;
    }
    if (freshPlainComment(comment, text, lastEdit, notBefore)) {
      confirmations.push({
        commentId: id,
        submissionId,
        userId,
        createdAt: String(comment.created_time),
      });
    }
  }
  if (confirmations.length > 1 || (confirmations.length === 0 && mismatchCount === 0)) return;

  // Notion returns a partial user in created_by. Verify its kind on the same connection.
  const person = object(await client.get(`users/${userId}`));
  client.signal.throwIfAborted();
  requireValue(person.object === "user" && notionId(person.id) === userId);
  if (person.type !== "person") return;
  if (!confirmations.length) onTextMismatch?.(mismatchCount);
  return confirmations[0];
}

/** Check one pinned read-only trial. The controller owns the decision to dispatch and publish. */
export async function readNotionTrialReadiness(
  config: NotionReadConfig,
  binding: NotionTrialBinding,
  http: typeof fetch = fetch,
  observe?:
    | ((questionBlock: JsonObject) => void)
    | { resultBlockId: string; observeResult: (resultBlock: JsonObject) => void },
): Promise<NotionTrialReadiness> {
  try {
    const pinned = structuredClone(binding);
    requireValue(
      pinned.answerConfirmation === undefined || pinned.answerConfirmation === "direct-comment",
    );
    const submissionId = notionId(pinned.submissionId);
    const pageId = notionId(pinned.pageId);
    const userId = notionId(pinned.authorizedUserId);
    requireValue(submissionId && pageId && submissionId !== pageId && userId);
    const notBefore = utcMillis(pinned.confirmationNotBefore);
    const client = createNotionReadClient(config, http);
    const blocks: JsonObject[] = [];
    let latestInstructionEdit = -Infinity;
    const loaded = await readNotionWithClient(client, {
      submissionId,
      pageId,
      observeBlock(block, inInstruction) {
        blocks.push(block);
        if (inInstruction) {
          latestInstructionEdit = Math.max(
            latestInstructionEdit,
            utcMillis(block.last_edited_time),
          );
        }
      },
    });
    const selected = loaded.instructions[0];
    if (
      loaded.instructions.length !== 1 ||
      selected?.submissionId !== submissionId ||
      selected.pageId !== pageId ||
      selected.instruction.goal !== pinned.instruction.goal ||
      selected.instruction.constraints !== pinned.instruction.constraints ||
      selected.instruction.completion !== pinned.instruction.completion
    ) {
      return { status: "held", reason: "binding-mismatch" };
    }

    const result = sectionParagraph(
      blocks,
      pageId,
      "결과",
      typeof observe === "object" ? observe.resultBlockId : undefined,
    );
    const resultBlockId = notionId(result?.id);
    if (!result || !resultBlockId) return { status: "held", reason: "unavailable-result-block" };

    let mismatchCount = 0;
    const confirmation = await directTrialConfirmation(
      client,
      submissionId,
      userId,
      trialConfirmationText,
      latestInstructionEdit,
      notBefore,
      (count) => {
        mismatchCount = count;
      },
    );
    if (!confirmation)
      return mismatchCount > 0
        ? { status: "held", reason: "confirmation-text-mismatch", mismatchCount }
        : { status: "held", reason: "confirmation-required" };
    const question = sectionParagraph(blocks, pageId, "열린 질문");
    const questionBlockId = notionId(question?.id);
    if (typeof observe === "object") observe.observeResult(result);
    if (question && typeof observe === "function") observe(question);
    return {
      status: "ready",
      resultBlockId,
      confirmationCommentId: confirmation.commentId,
      ...(questionBlockId && { questionBlockId }),
    };
  } catch {
    return { status: "incomplete" };
  }
}
