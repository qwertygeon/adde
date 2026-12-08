export interface Instruction {
  version: number;
  goal: string;
  constraints: string;
  completion: string;
}

export interface PilotPage {
  id: string;
  dataSourceId: string;
  projectId: string;
  title: string;
  instruction: Instruction;
  feedback: string;
  resultBlock: { id: string; text: string };
}

interface Actor {
  kind: "person" | "automation";
  id: string;
}

export interface Submission {
  id: string;
  dataSourceId: string;
  kind: "run" | "answer";
  status: "draft" | "submitted" | "processed";
  pageIds: string[];
  author: Actor;
  confirmation?: { submissionId: string; author: Actor };
  submittedAt: string;
}

export interface ResultTarget {
  pageId: string;
  blockId: string;
  dataSourceId: string;
  projectId: string;
}

export interface NotionPort {
  submitted(inboxId: string): readonly Submission[];
  readPage(id: string): PilotPage | undefined;
  writeResult(target: ResultTarget, text: string): boolean;
}

export function hasResultTarget(
  page: PilotPage | undefined,
  target: ResultTarget,
): page is PilotPage {
  return (
    page?.id === target.pageId &&
    page.dataSourceId === target.dataSourceId &&
    page.projectId === target.projectId &&
    page.resultBlock.id === target.blockId
  );
}

export function verifiedSubmitter(
  row: Submission,
  allowedUsers: readonly string[],
): string | undefined {
  let person = row.author;
  if (person.kind === "automation") {
    if (row.confirmation?.submissionId !== row.id) return undefined;
    person = row.confirmation.author;
  }
  return person.kind === "person" && person.id && allowedUsers.includes(person.id)
    ? person.id
    : undefined;
}

/** In-memory data sources. Reading a submitted row again models a repeated poll. */
export class MemoryNotion implements NotionPort {
  private readonly pages = new Map<string, PilotPage>();
  private readonly rows = new Map<string, Submission>();
  private writes = 0;

  get publicationCount(): number {
    return this.writes;
  }

  putPage(page: PilotPage): void {
    const copy = structuredClone(page);
    this.pages.set(copy.id, copy);
  }

  putSubmission(row: Submission): void {
    const copy = structuredClone(row);
    this.rows.set(copy.id, copy);
  }

  submitted(inboxId: string): Submission[] {
    return Array.from(this.rows.values())
      .filter((row) => row.dataSourceId === inboxId && row.status === "submitted")
      .map((row) => structuredClone(row));
  }

  readPage(id: string): PilotPage | undefined {
    const page = this.pages.get(id);
    return page && structuredClone(page);
  }

  writeResult(target: ResultTarget, text: string): boolean {
    const page = this.pages.get(target.pageId);
    if (!hasResultTarget(page, target)) return false;
    page.resultBlock.text = text;
    this.writes++;
    return true;
  }
}
