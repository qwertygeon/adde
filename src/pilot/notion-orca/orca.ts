import { randomUUID } from "node:crypto";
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
