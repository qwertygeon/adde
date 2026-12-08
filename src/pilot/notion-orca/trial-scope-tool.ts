import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import {
  compareExample,
  evidenceSchema,
  renderComparison,
  type ExampleWorkspace,
} from "./comparison.js";
import {
  answerInputSchema,
  trialQuestionKey,
  trialQuestionSchema,
  trialScopeAnswer,
  type TrialAnswerInput,
} from "./orca.js";
import { notionId } from "./read-response.js";
import type { NotionReadConfig } from "./read.js";
import { matchesTrialAnswer, readTrialAnswer, trialAnswerSchema } from "./trial-answer.js";
import { openQuestionSchema, type TrialQuestionTarget } from "./trial-publish.js";

/** Local prototype. Only this tool and its empty argument object are visible to the model. */
import { scopeToolDefinition as trialScopeTool } from "./trial-scope-mcp.mjs";
export { trialScopeTool };
const callParams = z
  .object({ name: z.literal(trialScopeTool.name), arguments: z.object({}).strict() })
  .strict();
const wireCall = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([z.string(), z.int()]),
    method: z.literal("tools/call"),
    params: callParams,
  })
  .strict();
const addressSchema = z.object({ worker: trialQuestionSchema, callId: z.string().min(1) }).strict();
export type ScopeToolAddress = z.infer<typeof addressSchema>;
export interface CompletedScopeToolTurn {
  address: ScopeToolAddress;
  turnId: string;
  completed: true;
  role: "assistant";
  phase: "final_answer";
  deliveryId: string;
  scope: string;
  evidence: unknown;
}
export type ScopeToolView = { address: ScopeToolAddress } & (
  { state: "open" | "expired" | "disconnected" } | { state: "answered"; input: TrialAnswerInput }
);
/** Supplied by the owner of this outstanding invocation, never decoded from model arguments.
 * The owner checks the same live connection, address and deadline when it applies the result.
 * Reapplying the same delivery ID to the same call must have one durable effect. */
export interface ScopeToolEndpoint {
  observe(): ScopeToolView | undefined;
  replyIfOpen(
    address: ScopeToolAddress,
    input: TrialAnswerInput,
    signal: AbortSignal,
  ): Promise<void>;
}
const savedCopy = z.object({ answer: trialAnswerSchema, input: answerInputSchema }).strict();
type ScopeToolStatus =
  "answered" | "held" | "disconnected" | "expired" | "wait-ended" | "delivery-pending";

/** The caller owns this temporary controller database and the already verified work/page target.
 * This prototype has no product registration, provider-session launcher or Notion credentials. */
export function localTrialScopeTool(
  db: DatabaseSync,
  original: TrialQuestionTarget,
  originalWorkspace: ExampleWorkspace,
) {
  const workspace = structuredClone(originalWorkspace);
  const target = structuredClone(original),
    key = trialQuestionKey(target.attempt);
  const { worker } = openQuestionSchema.parse(target.question);
  if (
    target.question.key !== key ||
    target.question.pageId !== target.binding.pageId ||
    !same(target.attempt, worker.binding) ||
    !same(target.receipt, worker.receipt) ||
    target.receipt.dispatchKey !== target.attempt.dispatchKey ||
    [
      target.inboxId,
      target.workSourceId,
      target.binding.pageId,
      target.binding.authorizedUserId,
      target.binding.submissionId,
      target.questionBlockId,
      target.resultBlockId,
      target.confirmationCommentId,
    ].some((v) => !v || notionId(v) !== v) ||
    new Set([
      target.binding.pageId,
      target.binding.submissionId,
      target.resultBlockId,
      target.questionBlockId,
    ]).size !== 4
  )
    throw Error("Invalid local scope target.");
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_open_scope (
    question_key TEXT PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, call_id TEXT NOT NULL,
    target TEXT NOT NULL, workspace TEXT NOT NULL, copy TEXT, issued INTEGER NOT NULL DEFAULT 0, answered INTEGER NOT NULL DEFAULT 0,
    result TEXT, UNIQUE(thread,turn), UNIQUE(thread,call_id),
    CHECK(issued=0 OR copy IS NOT NULL), CHECK(answered=0 OR issued=1), CHECK(result IS NULL OR answered=1)
  ) STRICT`);
  const find = () => db.prepare("SELECT * FROM pilot_open_scope WHERE question_key=?").get(key);
  function pinned(row: ReturnType<typeof find>): boolean {
    return (
      !!row &&
      same(JSON.parse(String(row.target)), target) &&
      same(JSON.parse(String(row.workspace)), workspace) &&
      row.thread === worker.threadId &&
      row.turn === worker.turnId
    );
  }
  function copyFrom(raw: unknown) {
    const { answer, input } = savedCopy.parse(JSON.parse(String(raw)));
    if (
      !matchesTrialAnswer(answer, target) ||
      input.questionKey !== answer.questionKey ||
      input.version !== answer.version ||
      input.text !== answer.text
    )
      throw Error("Mismatched scope answer.");
    return input;
  }
  function pin(address: ScopeToolAddress) {
    if (!addressSchema.safeParse(address).success || !same(address.worker, worker)) return false;
    db.prepare(
      `INSERT INTO pilot_open_scope(question_key,thread,turn,call_id,target,workspace)
        VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    ).run(
      key,
      worker.threadId,
      worker.turnId,
      address.callId,
      JSON.stringify(target),
      JSON.stringify(workspace),
    );
    const row = find();
    return pinned(row) && row?.call_id === address.callId;
  }
  return {
    pin,
    /** Controller entry. The transport is explicit so the prototype never implicitly uses fetch. */
    async collect(config: NotionReadConfig, http: typeof fetch) {
      const row = find();
      if (
        !pinned(row) ||
        config.inboxId !== target.inboxId ||
        config.workId !== target.workSourceId
      )
        return "held";
      if (row?.copy != null) {
        copyFrom(row.copy);
        return "saved";
      }
      const read = await readTrialAnswer(config, structuredClone(target), http);
      if (read.status !== "verified") return read.status;
      if (!matchesTrialAnswer(read.answer, target)) return "held";
      const input: TrialAnswerInput = {
        deliveryId: randomUUID(),
        questionKey: key,
        version: 1,
        text: read.answer.text,
      };
      db.prepare(
        "UPDATE pilot_open_scope SET copy=? WHERE question_key=? AND target=? AND copy IS NULL",
      ).run(JSON.stringify({ answer: read.answer, input }), key, String(row?.target));
      const stored = find();
      if (!pinned(stored) || stored?.copy == null) return "held";
      copyFrom(stored.copy);
      return "saved";
    },
    /** A single pending tools/call. Local wait expiry ends this connection's wait, not the owner's native request. */
    async call(
      params: unknown,
      endpoint: ScopeToolEndpoint,
      wait: { signal: AbortSignal; waitMs: number; pollMs?: number },
    ): Promise<ScopeToolStatus> {
      if (!callParams.safeParse(params).success) return "held";
      const pollMs = wait.pollMs ?? 250;
      if (
        !Number.isSafeInteger(wait.waitMs) ||
        wait.waitMs <= 0 ||
        wait.waitMs > 2_147_483_647 ||
        !Number.isSafeInteger(pollMs) ||
        pollMs <= 0
      )
        throw Error("Invalid local wait.");
      const deadline = performance.now() + wait.waitMs;
      const stop = AbortSignal.any([wait.signal, AbortSignal.timeout(wait.waitMs)]);
      if (wait.signal.aborted) return "disconnected";
      const observe = () => {
        try {
          return endpoint.observe();
        } catch {
          return undefined;
        }
      };
      const first = observe();
      if (!first) return "disconnected";
      const parsed = addressSchema.safeParse(first.address);
      if (!parsed.success) return "held";
      const address = parsed.data;
      if (!same(address.worker, worker)) return "held";
      if (first.state === "open") pin(address);
      for (;;) {
        const view = observe();
        if (!view || wait.signal.aborted) return "disconnected";
        if (!same(view.address, address)) return "held";
        if (view.state === "expired" || view.state === "disconnected") return view.state;
        const row = find();
        if (!pinned(row) || row?.call_id !== address.callId) return "held";
        if (view.state === "answered") {
          if (
            row.issued !== 1 ||
            typeof row.copy !== "string" ||
            !same(copyFrom(row.copy), view.input)
          )
            return "held";
          db.prepare(
            "UPDATE pilot_open_scope SET answered=1 WHERE question_key=? AND call_id=? AND copy=?",
          ).run(key, address.callId, row.copy);
          return "answered";
        }
        if (view.state !== "open" || row.answered === 1) return "held";
        const remaining = deadline - performance.now();
        if (stop.aborted || remaining <= 0) return "wait-ended";
        if (typeof row.copy === "string") {
          const input = copyFrom(row.copy);
          db.prepare(
            "UPDATE pilot_open_scope SET issued=1 WHERE question_key=? AND call_id=? AND copy=?",
          ).run(key, address.callId, row.copy);
          let onStop: () => void = () => {};
          const stopped = new Promise<void>((resolve) => {
            onStop = resolve;
            stop.addEventListener("abort", onStop, { once: true });
          });
          try {
            if (!stop.aborted)
              await Promise.race([
                endpoint.replyIfOpen(structuredClone(address), input, stop),
                stopped,
              ]);
          } catch {
            // The native result may already have been committed. Only independent readback confirms it.
          } finally {
            stop.removeEventListener("abort", onStop);
          }
          const after = observe();
          if (!after || after.state === "disconnected") return "delivery-pending";
          if (!same(after.address, address)) return "held";
          if (after.state === "expired") return "expired";
          if (after.state !== "answered") return "delivery-pending";
          continue;
        }
        try {
          await sleep(Math.min(remaining, pollMs), undefined, { signal: stop });
        } catch (error) {
          if (wait.signal.aborted) return "disconnected";
          if (stop.aborted) return "wait-ended";
          throw error;
        }
      }
    },
    /** Local report receipt, after a completed final on the very turn that asked the question. */
    recordResult(completion: CompletedScopeToolTurn) {
      const row = find(),
        expected = compareExample(workspace),
        evidence = evidenceSchema.safeParse(completion.evidence);
      if (
        !pinned(row) ||
        row?.answered !== 1 ||
        completion.role !== "assistant" ||
        completion.phase !== "final_answer" ||
        completion.completed !== true ||
        !same(completion.address, { worker, callId: row.call_id }) ||
        completion.turnId !== worker.turnId ||
        completion.scope !== trialScopeAnswer ||
        !expected ||
        !evidence.success ||
        !same(completion.evidence, expected)
      )
        return;
      const input = copyFrom(row.copy);
      if (completion.deliveryId !== input.deliveryId) return;
      const result = {
        pageId: target.binding.pageId,
        blockId: target.resultBlockId,
        turnId: worker.turnId,
        deliveryId: input.deliveryId,
        text:
          trialScopeAnswer +
          " 검토했습니다.\n" +
          renderComparison(evidence.data, target.attempt.instructionVersion),
      };
      const encoded = JSON.stringify(result);
      db.prepare(
        "UPDATE pilot_open_scope SET result=? WHERE question_key=? AND answered=1 AND result IS NULL",
      ).run(encoded, key);
      if (find()?.result === encoded) return result;
    },
  };
}

/** Bind the transport before handling any model input. The worker cannot select the database,
 * call address, submitter, timeout, or a destination for the result. */
export function bindTrialScopeTool(
  controller: Pick<ReturnType<typeof localTrialScopeTool>, "call">,
  endpoint: ScopeToolEndpoint,
  wait: Parameters<typeof controller.call>[2],
  requestId: string | number,
) {
  return {
    listTools: () => ({ tools: [structuredClone(trialScopeTool)] }),
    async callTool(frame: unknown): Promise<ScopeToolStatus> {
      const request = wireCall.safeParse(frame);
      if (!request.success || request.data.id !== requestId) return "held";
      // The model-facing result is written by the bound endpoint on this request ID.
      return controller.call(request.data.params, endpoint, wait);
    },
  };
}
