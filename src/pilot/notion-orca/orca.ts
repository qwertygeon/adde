import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { compareExample, evidenceSchema, type ExampleWorkspace } from "./comparison.js";
import type { Instruction } from "./notion.js";

const id = z.string().regex(/^\S+$/);
const bindingSchema = z.object({
  projectId: id,
  workId: id,
  taskId: id,
  sessionId: id,
  attemptId: id,
  instructionVersion: z.number().int().positive(),
  dispatchKey: id,
});

export const receiptSchema = z.object({ dispatchKey: id, runId: id, taskId: id, dispatchId: id });
export const reportSchema = z.object({
  binding: bindingSchema,
  receipt: receiptSchema,
  evidence: evidenceSchema,
});
import {
  scopeQuestion as trialScopeQuestion,
  scopeAnswer as trialScopeAnswer,
} from "./trial-scope-mcp.mjs";
export { trialScopeQuestion, trialScopeAnswer };
export const trialQuestionSchema = reportSchema
  .pick({ binding: true, receipt: true })
  .extend({
    kind: z.literal("question"),
    question: z.literal(trialScopeQuestion),
    hostId: z.string().min(1),
    terminal: z.string().regex(/^term_[A-Za-z0-9-]+$/),
    incarnationId: id,
    threadId: id,
    turnId: id,
  })
  .strict();
export type TrialWorkerQuestion = z.infer<typeof trialQuestionSchema>;

export const answerInputSchema = z
  .object({
    deliveryId: z.uuid(),
    questionKey: id,
    version: z.literal(1),
    text: z.literal(trialScopeAnswer),
  })
  .strict();
export const scopeReportSchema = reportSchema
  .extend({
    scopeCall: z
      .object({ worker: trialQuestionSchema, callId: id, sessionId: id, input: answerInputSchema })
      .strict(),
  })
  .strict()
  .refine(
    (r) =>
      isDeepStrictEqual(r.binding, r.scopeCall.worker.binding) &&
      isDeepStrictEqual(r.receipt, r.scopeCall.worker.receipt) &&
      r.scopeCall.input.questionKey === trialQuestionKey(r.binding),
  );
export type ScopeWorkerReport = z.infer<typeof scopeReportSchema>;
export const answerTurnSchema = z
  .object({
    parentTurnId: id,
    turnId: id,
    role: z.literal("user"),
    input: answerInputSchema,
  })
  .strict();
export type TrialAnswerInput = z.infer<typeof answerInputSchema>;
export const deliveredAnswerSchema = z
  .object({ worker: trialQuestionSchema, nextTurn: answerTurnSchema })
  .strict()
  .refine(
    ({ worker, nextTurn }) =>
      worker.turnId === nextTurn.parentTurnId &&
      worker.turnId !== nextTurn.turnId &&
      worker.binding.dispatchKey === worker.receipt.dispatchKey &&
      nextTurn.input.questionKey === trialQuestionKey(worker.binding),
  );
export type TrialDeliveredAnswer = z.infer<typeof deliveredAnswerSchema>;

export function trialQuestionKey(attempt: AttemptBinding): string {
  return attempt.dispatchKey + "/scope";
}

export const followUpReportSchema = reportSchema
  .extend({
    evidence: z
      .object({
        guide: evidenceSchema.shape.guide.strict(),
        help: evidenceSchema.shape.help.strict(),
      })
      .strict(),
    followUp: z
      .object({ delivery: deliveredAnswerSchema, scope: z.literal(trialScopeAnswer) })
      .strict(),
  })
  .strict()
  .refine(
    ({ binding, receipt, followUp }) =>
      isDeepStrictEqual(binding, followUp.delivery.worker.binding) &&
      isDeepStrictEqual(receipt, followUp.delivery.worker.receipt),
  );
export type TrialFollowUpReport = z.infer<typeof followUpReportSchema>;

/** Positive evidence that an observed dispatch or completed turn conflicts with the original. */
export class TrialWorkerConflict extends Error {}

export type AttemptBinding = z.infer<typeof bindingSchema>;
export type OrcaReceipt = z.infer<typeof receiptSchema>;
export type WorkerReport = z.infer<typeof reportSchema>;

export interface Assignment {
  binding: AttemptBinding;
  workspaceId: string;
  instruction: Instruction;
}

export interface OrcaPort {
  start(assignment: Assignment): OrcaReceipt | undefined;
  lookup(dispatchKey: string): OrcaReceipt | undefined;
}

/** A worker double with an addressable dispatch, including after loss of the start reply. */
export class MemoryOrca implements OrcaPort {
  private readonly workspace: ExampleWorkspace;
  private readonly runs = new Map<string, { assignment: Assignment; receipt: OrcaReceipt }>();
  private starts = 0;

  constructor(workspace: ExampleWorkspace) {
    this.workspace = structuredClone(workspace);
  }

  get startCalls(): number {
    return this.starts;
  }

  start(assignment: Assignment): OrcaReceipt | undefined {
    this.starts++;
    if (assignment.workspaceId !== this.workspace.id) return undefined;
    const { dispatchKey } = assignment.binding;
    const previous = this.lookup(dispatchKey);
    if (previous) return previous;
    const receipt = {
      dispatchKey,
      runId: `run-${randomUUID()}`,
      taskId: `task-${randomUUID()}`,
      dispatchId: `dispatch-${randomUUID()}`,
    };
    this.runs.set(dispatchKey, { assignment: structuredClone(assignment), receipt });
    return structuredClone(receipt);
  }

  lookup(dispatchKey: string): OrcaReceipt | undefined {
    const run = this.runs.get(dispatchKey);
    return run && structuredClone(run.receipt);
  }

  report(dispatchKey: string): WorkerReport | undefined {
    const run = this.runs.get(dispatchKey);
    const evidence = run && compareExample(this.workspace);
    if (!run || !evidence) return undefined;
    return {
      binding: structuredClone(run.assignment.binding),
      receipt: structuredClone(run.receipt),
      evidence,
    };
  }
}
