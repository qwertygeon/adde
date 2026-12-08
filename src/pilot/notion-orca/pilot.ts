import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ENTITY_ID_PREFIXES } from "../../workflow/domain/ids.js";
import { compareExample, renderComparison, type ExampleWorkspace } from "./comparison.js";
import {
  hasResultTarget,
  verifiedSubmitter,
  type NotionPort,
  type Instruction,
  type ResultTarget,
  type Submission,
} from "./notion.js";
import {
  receiptSchema,
  reportSchema,
  type AttemptBinding,
  type OrcaPort,
  type OrcaReceipt,
  type WorkerReport,
} from "./orca.js";

export interface PilotProject {
  id: string;
  inboxId: string;
  workSourceId: string;
  allowedUsers: string[];
  requiresPlanApproval: boolean;
  workspace: ExampleWorkspace;
}

interface Intake {
  rowId: string;
  inboxId: string;
  authorId: string;
  submittedBy: string;
  submittedAt: string;
  receivedAt: string;
}

interface Attempt {
  binding: AttemptBinding;
  receipt?: OrcaReceipt;
}

interface PilotWork {
  id: string;
  target: ResultTarget;
  instruction: Instruction;
  submissions: Intake[];
  state:
    "awaiting-plan-approval" | "confirming-start" | "running" | "publication-pending" | "published";
  attempt?: Attempt;
  result?: { report: WorkerReport; text: string };
}

function newId(kind: "work" | "task" | "attempt" | "dispatch"): string {
  return ENTITY_ID_PREFIXES[kind] + randomUUID().replaceAll("-", "");
}

/** One process owns intake, dispatch, acceptance and publication for one registered project. */
export class NotionOrcaPilot {
  private readonly project: PilotProject;
  private readonly works = new Map<string, PilotWork>();
  private readonly byPage = new Map<string, PilotWork>();
  private readonly byRow = new Map<string, PilotWork>();
  private acceptances = 0;

  constructor(
    project: PilotProject,
    private readonly notion: NotionPort,
    private readonly orca: OrcaPort,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {
    this.project = structuredClone(project);
  }

  get workCount(): number {
    return this.works.size;
  }

  get acceptedCount(): number {
    return this.acceptances;
  }

  workForSubmission(rowId: string): PilotWork | undefined {
    const work = this.byRow.get(rowId);
    return work && structuredClone(work);
  }

  poll(): void {
    for (const row of this.notion.submitted(this.project.inboxId))
      this.receiveRow(structuredClone(row));
  }

  private receiveRow(row: Submission): void {
    if (
      row.dataSourceId !== this.project.inboxId ||
      row.status !== "submitted" ||
      !row.id.trim() ||
      row.kind !== "run" ||
      row.pageIds.length !== 1 ||
      this.byRow.has(row.id)
    )
      return;
    const pageId = row.pageIds[0];
    const userId = verifiedSubmitter(row, this.project.allowedUsers);
    if (!pageId?.trim() || !userId) return;
    const page = structuredClone(this.notion.readPage(pageId));
    if (
      !page ||
      page.id !== pageId ||
      page.dataSourceId !== this.project.workSourceId ||
      page.projectId !== this.project.id
    )
      return;
    const intake: Intake = {
      rowId: row.id,
      inboxId: row.dataSourceId,
      authorId: row.author.id,
      submittedBy: userId,
      submittedAt: row.submittedAt,
      receivedAt: this.now(),
    };
    const existing = this.byPage.get(pageId);
    if (existing) {
      existing.submissions.push(intake);
      this.byRow.set(row.id, existing);
      return;
    }
    const { version, goal, constraints, completion } = page.instruction;
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !goal.trim() ||
      !constraints.trim() ||
      !completion.trim() ||
      !page.resultBlock.id.trim()
    )
      return;
    const canStart = this.project.requiresPlanApproval === false;
    const work: PilotWork = {
      id: newId("work"),
      target: {
        pageId,
        blockId: page.resultBlock.id,
        dataSourceId: page.dataSourceId,
        projectId: page.projectId,
      },
      instruction: page.instruction,
      submissions: [intake],
      state: canStart ? "confirming-start" : "awaiting-plan-approval",
    };
    this.works.set(work.id, work);
    this.byPage.set(pageId, work);
    this.byRow.set(row.id, work);
    if (canStart) this.start(work);
  }

  private start(work: PilotWork): void {
    const binding: AttemptBinding = {
      projectId: this.project.id,
      workId: work.id,
      taskId: newId("task"),
      sessionId: `session-${randomUUID()}`,
      attemptId: newId("attempt"),
      instructionVersion: work.instruction.version,
      dispatchKey: newId("dispatch"),
    };
    work.attempt = { binding };
    // Save the attempt before handing it to the worker, even if the reply never arrives.
    let receipt;
    try {
      receipt = this.orca.start(
        structuredClone({
          binding,
          workspaceId: this.project.workspace.id,
          instruction: work.instruction,
        }),
      );
    } catch {
      return;
    }
    this.confirmStart(work, receipt);
  }

  private confirmStart(work: PilotWork, receipt: OrcaReceipt | undefined): boolean {
    if (work.state !== "confirming-start" || !work.attempt) return false;
    const parsed = receiptSchema.safeParse(receipt);
    if (!parsed.success || parsed.data.dispatchKey !== work.attempt.binding.dispatchKey)
      return false;
    work.attempt.receipt = parsed.data;
    work.state = "running";
    return true;
  }

  reconcile(workId: string): boolean {
    const work = this.works.get(workId);
    if (work?.state !== "confirming-start" || !work.attempt) return false;
    let receipt;
    try {
      receipt = this.orca.lookup(work.attempt.binding.dispatchKey);
    } catch {
      return false;
    }
    return this.confirmStart(work, receipt);
  }

  receiveReport(input: unknown): boolean {
    const parsed = reportSchema.safeParse(input);
    if (!parsed.success) return false;
    const report = parsed.data;
    const work = this.works.get(report.binding.workId);
    if (
      work?.state !== "running" ||
      !work.attempt?.receipt ||
      !isDeepStrictEqual(work.attempt.binding, report.binding) ||
      !isDeepStrictEqual(work.attempt.receipt, report.receipt) ||
      !isDeepStrictEqual(compareExample(this.project.workspace), report.evidence)
    )
      return false;
    work.result = { report, text: renderComparison(report.evidence, work.instruction.version) };
    work.state = "publication-pending";
    this.acceptances++;
    this.publish(work.id);
    return true;
  }

  publish(workId: string): boolean {
    const work = this.works.get(workId);
    if (work?.state !== "publication-pending" || !work.result) return false;
    try {
      const page = this.notion.readPage(work.target.pageId);
      if (!hasResultTarget(page, work.target)) return false;
      if (
        page.resultBlock.text !== work.result.text &&
        !this.notion.writeResult({ ...work.target }, work.result.text)
      )
        return false;
    } catch {
      // A lost acknowledgement leaves the accepted text available for read-back.
      return false;
    }
    work.state = "published";
    return true;
  }
}
