import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { renderComparison } from "./comparison.js";
import {
  reportSchema,
  scopeReportSchema,
  type ScopeWorkerReport,
  followUpReportSchema,
  trialQuestionKey,
  trialQuestionSchema,
  type AttemptBinding,
  type OrcaReceipt,
  type WorkerReport,
  type TrialFollowUpReport,
} from "./orca.js";
import { notionId, object, pageFromSource, requireValue } from "./read-response.js";
import { createNotionReadClient, type NotionReadConfig } from "./read.js";
import {
  matchesTrialAnswer,
  readTrialAnswer,
  trialAnswerSchema,
  type TrialAnswer,
} from "./trial-answer.js";
import {
  readNotionTrialReadiness,
  type ConfirmationWaitReason,
  type TrialHold,
  paragraphState,
  type ParagraphState,
  type NotionTrialBinding,
  type NotionTrialReadiness,
} from "./trial-readiness.js";

/** A controller-owned record saved after independent acceptance and before any PATCH. */
export interface NotionTrialPublication {
  inboxId: string;
  workSourceId: string;
  binding: NotionTrialBinding;
  resultBlockId: string;
  confirmationCommentId: string;
  attempt: AttemptBinding;
  receipt: OrcaReceipt;
  acceptedReport: WorkerReport | TrialFollowUpReport | ScopeWorkerReport;
  confirmedAnswer?: TrialAnswer;
}

type PatchReceipt = "acknowledged" | "uncertain";

export type NotionTrialPublicationResult =
  | { status: "published"; resultBlockId: string; patch: PatchReceipt | "not-sent" }
  | TrialHold<
      | "invalid-publication"
      | "binding-mismatch"
      | ConfirmationWaitReason
      | "unavailable-result-block"
      | "result-conflict"
      | "publication-in-progress"
    >
  | { status: "incomplete" }
  | {
      status: "publication-pending";
      reason: "empty-result" | "result-conflict" | "unavailable-result-block" | "lookup-incomplete";
      patch: PatchReceipt;
    }
  | {
      status: "publication-pending";
      reason: "rate-limited";
      patch: "uncertain";
      retryAfterSeconds: number | null;
    };

function prepare(
  config: NotionReadConfig,
  publication: NotionTrialPublication,
  http: typeof fetch,
) {
  const pinned = structuredClone(publication);
  const connection = structuredClone(config);
  const readHttp: typeof fetch = (input, init) => http(input, { ...init, cache: "no-store" });
  const client = () => createNotionReadClient(connection, readHttp);
  const { inboxId, workId } = client();
  const pageId = notionId(pinned.binding.pageId);
  const submissionId = notionId(pinned.binding.submissionId);
  const resultBlockId = notionId(pinned.resultBlockId);
  const confirmationCommentId = notionId(pinned.confirmationCommentId);
  const scoped =
    "followUp" in pinned.acceptedReport
      ? followUpReportSchema.parse(pinned.acceptedReport)
      : undefined;
  const tool =
    "scopeCall" in pinned.acceptedReport
      ? scopeReportSchema.parse(pinned.acceptedReport)
      : undefined;
  const report = tool ?? scoped ?? reportSchema.parse(pinned.acceptedReport);
  requireValue(
    inboxId === notionId(pinned.inboxId) &&
      workId === notionId(pinned.workSourceId) &&
      pageId &&
      submissionId &&
      submissionId !== pageId &&
      resultBlockId &&
      confirmationCommentId &&
      isDeepStrictEqual(report.binding, pinned.attempt) &&
      isDeepStrictEqual(report.receipt, pinned.receipt) &&
      report.receipt.dispatchKey === report.binding.dispatchKey,
  );
  const comparison = renderComparison(report.evidence, report.binding.instructionVersion);
  const scope = tool?.scopeCall.input.text ?? scoped?.followUp.scope;
  const worker = tool?.scopeCall.worker ?? scoped?.followUp.delivery.worker;
  let answerTarget: TrialQuestionTarget | undefined;
  if (pinned.binding.answerConfirmation === "direct-comment" && worker) {
    const answer = trialAnswerSchema.parse(pinned.confirmedAnswer);
    requireValue(answer.confirmation);
    answerTarget = {
      ...pinned,
      questionBlockId: answer.confirmation.questionBlockId,
      question: { key: trialQuestionKey(pinned.attempt), version: 1, pageId, worker },
    };
    requireValue(matchesTrialAnswer(answer, answerTarget));
  } else requireValue(pinned.confirmedAnswer === undefined);
  const text = scope ? scope + " 검토했습니다.\n" + comparison : comparison;
  // The trial writes one text run. Notion limits each run's text.content to 2,000 characters.
  requireValue(text.length <= 2000 && Buffer.from(text, "utf8").toString("utf8") === text);
  return {
    pinned,
    answerTarget,
    connection,
    readHttp,
    client,
    workId,
    pageId,
    resultBlockId,
    confirmationCommentId,
    text,
  };
}

type Target = ReturnType<typeof prepare>;

async function readParagraph(
  { get, signal }: ReturnType<typeof createNotionReadClient>,
  pageId: string,
  blockId: string,
  text: string,
): Promise<ParagraphState> {
  const block = object(await get(`blocks/${blockId}`));
  signal.throwIfAborted();
  return paragraphState(block, pageId, blockId, text);
}

async function lookupResult(
  target: Target,
): Promise<ParagraphState | Exclude<NotionTrialReadiness, { status: "ready" }>> {
  const client = target.client();
  const { pageId, workId } = target;
  if (
    !("followUp" in target.pinned.acceptedReport) &&
    !("scopeCall" in target.pinned.acceptedReport)
  ) {
    const page = pageFromSource(await client.get(`pages/${pageId}`), workId, pageId);
    if (!page || page.unavailable) return "unavailable";
    const state = await readParagraph(client, pageId, target.resultBlockId, target.text);
    // Initial sends check readiness below. A matching paragraph must also prove its bound submission on recovery.
    if (state !== "matches") return state;
  }
  let listed: ParagraphState | undefined;
  const current = await readNotionTrialReadiness(
    target.connection,
    target.pinned.binding,
    target.readHttp,
    {
      resultBlockId: target.resultBlockId,
      observeResult: (block) => {
        listed = paragraphState(block, pageId, target.resultBlockId, target.text);
      },
    },
  );
  if (current.status !== "ready") return current;
  if (current.confirmationCommentId !== target.confirmationCommentId)
    return { status: "held", reason: "confirmation-required" };
  if (current.resultBlockId !== target.resultBlockId) return "unavailable";
  if (target.answerTarget) {
    if (current.questionBlockId !== target.answerTarget.questionBlockId)
      return { status: "held", reason: "binding-mismatch" };
    const checked = await readTrialAnswer(
      target.connection,
      target.answerTarget,
      target.readHttp,
      target.pinned.confirmedAnswer,
    );
    if (checked.status === "incomplete") return { status: "incomplete" };
    if (checked.status !== "verified") return { status: "held", reason: "confirmation-required" };
  }
  const direct = await readParagraph(client, pageId, target.resultBlockId, target.text);
  return direct === listed ? direct : "unavailable";
}

async function observePublication(
  target: Target,
  patch: PatchReceipt,
): Promise<NotionTrialPublicationResult> {
  try {
    const state = await lookupResult(target);
    if (typeof state !== "string")
      return {
        status: "publication-pending",
        reason: state.status === "incomplete" ? "lookup-incomplete" : "unavailable-result-block",
        patch,
      };
    switch (state) {
      case "matches":
        return { status: "published", resultBlockId: target.resultBlockId, patch };
      case "occupied":
        return { status: "publication-pending", reason: "result-conflict", patch };
      case "empty":
        return { status: "publication-pending", reason: "empty-result", patch };
      case "unavailable":
        return { status: "publication-pending", reason: "unavailable-result-block", patch };
    }
  } catch {
    return { status: "publication-pending", reason: "lookup-incomplete", patch };
  }
}

async function patchParagraph(
  connection: NotionReadConfig,
  blockId: string,
  text: string,
  http: typeof fetch,
): Promise<PatchReceipt | { retryAfterSeconds: number | null }> {
  try {
    const response = await http(new URL(`https://api.notion.com/v1/blocks/${blockId}`), {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${connection.token}`,
        "Notion-Version": "2026-12-01",
        "Content-Type": "application/json",
      },
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({
        paragraph: { rich_text: [{ type: "text", text: { content: text } }] },
      }),
    });
    await response.body?.cancel();
    if (response.status === 429 || response.status === 529) {
      const delay = response.headers.get("Retry-After");
      return {
        retryAfterSeconds:
          delay && /^\d+$/.test(delay) && Number.isSafeInteger(Number(delay))
            ? Number(delay)
            : null,
      };
    }
    return response.status === 200 && !response.redirected ? "acknowledged" : "uncertain";
  } catch {
    // Transport failure can occur after Notion has applied the write.
    return "uncertain";
  }
}

const publishing = new Set<string>();

/** One initial send. Notion exposes no conditional update, so concurrent remote edits between the final read and PATCH can race. */
export async function publishNotionTrialResult(
  config: NotionReadConfig,
  publication: NotionTrialPublication,
  http: typeof fetch = fetch,
): Promise<NotionTrialPublicationResult> {
  let target;
  try {
    target = prepare(config, publication, http);
  } catch {
    return { status: "held", reason: "invalid-publication" };
  }
  const { resultBlockId, confirmationCommentId } = target;
  if (publishing.has(resultBlockId)) return { status: "held", reason: "publication-in-progress" };
  publishing.add(resultBlockId);
  try {
    const existing = await lookupResult(target);
    if (typeof existing !== "string") return existing;
    if (existing === "matches") return { status: "published", resultBlockId, patch: "not-sent" };
    if (existing === "occupied") return { status: "held", reason: "result-conflict" };
    if (existing === "unavailable") return { status: "held", reason: "unavailable-result-block" };
    if (
      !("followUp" in target.pinned.acceptedReport) &&
      !("scopeCall" in target.pinned.acceptedReport)
    ) {
      // Scoped lookup already checked the instruction, confirmation and the listed paragraph.
      const readiness = await readNotionTrialReadiness(
        target.connection,
        target.pinned.binding,
        target.readHttp,
      );
      if (readiness.status !== "ready") return readiness;
      if (readiness.resultBlockId !== resultBlockId)
        return { status: "held", reason: "unavailable-result-block" };
      if (readiness.confirmationCommentId !== confirmationCommentId)
        return { status: "held", reason: "confirmation-required" };
    }

    const latest = await readParagraph(target.client(), target.pageId, resultBlockId, target.text);
    if (latest === "matches") return { status: "published", resultBlockId, patch: "not-sent" };
    if (latest === "occupied") return { status: "held", reason: "result-conflict" };
    if (latest === "unavailable") return { status: "held", reason: "unavailable-result-block" };
    const patch = await patchParagraph(target.connection, resultBlockId, target.text, http);
    if (typeof patch !== "string")
      return {
        status: "publication-pending",
        reason: "rate-limited",
        patch: "uncertain",
        ...patch,
      };
    return await observePublication(target, patch);
  } catch {
    return { status: "incomplete" };
  } finally {
    publishing.delete(resultBlockId);
  }
}

/** Recover a possibly sent publication by observation alone, including after a restart. */
export async function recoverNotionTrialPublication(
  config: NotionReadConfig,
  publication: NotionTrialPublication,
  http: typeof fetch = fetch,
): Promise<NotionTrialPublicationResult> {
  let target;
  try {
    target = prepare(config, publication, http);
  } catch {
    return { status: "held", reason: "invalid-publication" };
  }
  return observePublication(target, "uncertain");
}

export const openQuestionSchema = z
  .object({
    key: z.string(),
    version: z.literal(1),
    pageId: z.string(),
    worker: trialQuestionSchema,
  })
  .strict();

export { trialQuestionKey };
export { paragraphState, readOpenQuestionEdit } from "./trial-readiness.js";

export interface TrialQuestionTarget extends Omit<
  NotionTrialPublication,
  "acceptedReport" | "confirmedAnswer"
> {
  questionBlockId: string;
  question: z.infer<typeof openQuestionSchema>;
}

export type TrialQuestionPublicationResult =
  | Exclude<NotionTrialReadiness, { status: "ready" }>
  | {
      status: "held";
      reason: "unavailable-question-block" | "question-conflict" | "invalid-publication";
    }
  | { status: "question-open" | "question-publication-pending" };

/** Recover by observation. Only the controller that durably reserves the first send may PATCH. */
export async function reconcileNotionTrialQuestion(
  inputConfig: NotionReadConfig,
  target: TrialQuestionTarget,
  reserve: (() => boolean | Promise<boolean>) | undefined,
  http: typeof fetch = fetch,
): Promise<TrialQuestionPublicationResult> {
  const config = structuredClone(inputConfig);
  const {
    binding,
    questionBlockId,
    confirmationCommentId,
    resultBlockId,
    inboxId,
    workSourceId,
    attempt,
    receipt,
    question,
  } = structuredClone(target);
  const readHttp: typeof fetch = (input, init) => http(input, { ...init, cache: "no-store" });
  const pageId = notionId(binding.pageId);
  const accepted = openQuestionSchema.safeParse(question);
  if (
    !accepted.success ||
    accepted.data.key !== trialQuestionKey(attempt) ||
    accepted.data.pageId !== pageId ||
    !isDeepStrictEqual(accepted.data.worker.binding, attempt) ||
    !isDeepStrictEqual(accepted.data.worker.receipt, receipt) ||
    receipt.dispatchKey !== attempt.dispatchKey ||
    notionId(config.inboxId) !== inboxId ||
    notionId(config.workId) !== workSourceId
  )
    return { status: "held", reason: "invalid-publication" };
  if (
    !pageId ||
    !questionBlockId ||
    notionId(questionBlockId) !== questionBlockId ||
    [pageId, notionId(binding.submissionId), notionId(resultBlockId)].includes(questionBlockId)
  )
    return { status: "held", reason: "unavailable-question-block" };
  const text = accepted.data.worker.question;
  const observe = async (): Promise<
    ParagraphState | Exclude<NotionTrialReadiness, { status: "ready" }>
  > => {
    let listed: ParagraphState | undefined;
    const current = await readNotionTrialReadiness(config, binding, readHttp, (block) => {
      listed = paragraphState(block, pageId, questionBlockId, text);
    });
    if (current.status !== "ready") return current;
    if (current.confirmationCommentId !== confirmationCommentId)
      return { status: "held", reason: "confirmation-required" };
    if (current.resultBlockId !== resultBlockId || current.questionBlockId !== questionBlockId)
      return "unavailable";
    const direct = await readParagraph(
      createNotionReadClient(config, readHttp),
      pageId,
      questionBlockId,
      text,
    );
    return direct === listed ? direct : "unavailable";
  };

  let reserved = reserve === undefined;
  try {
    let state = await observe();
    if (!reserved && state === "empty" && (await reserve?.())) {
      reserved = true;
      const response = await patchParagraph(config, questionBlockId, text, http);
      if (typeof response !== "string") return { status: "question-publication-pending" };
      state = await observe();
    }
    if (typeof state !== "string") {
      if (reserved && state.status === "incomplete")
        return { status: "question-publication-pending" };
      return state;
    }
    if (state === "matches" && reserved) return { status: "question-open" };
    if (state === "unavailable") return { status: "held", reason: "unavailable-question-block" };
    if (state === "empty") return { status: "question-publication-pending" };
    return { status: "held", reason: "question-conflict" };
  } catch {
    return { status: reserved ? "question-publication-pending" : "incomplete" };
  }
}
