import type { CreateWorkCommand } from "./commands.js";
import { contentHashOf } from "./derivation/dedup-key.js";
import type { ProjectId } from "./ids.js";
import { parseUtcInstant, type UtcInstant } from "./values.js";

interface NotionOrigin {
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly sourceId: string;
  readonly pageId: string;
  readonly submissionId: string;
  readonly kind: "initial";
  readonly submitterId: string;
  readonly evidence: string;
  readonly submittedAt: UtcInstant;
  readonly receivedAt: UtcInstant;
}
interface PinnedInstruction extends NotionOrigin {
  readonly instructionVersion: number;
  readonly instruction: string;
  readonly resultSlot: string;
}

/** Stable across replays. The first receipt owns the reference, including its original times. */
export function notionReceiptId(projectId: ProjectId, row: PinnedInstruction) {
  return contentHashOf(
    JSON.stringify([
      "notion-initial-v1",
      projectId,
      row.workspaceId,
      row.sourceId,
      row.inboxId,
      row.pageId,
      row.submissionId,
      row.kind,
      row.submitterId,
      row.evidence,
      row.instructionVersion,
      contentHashOf(row.instruction),
      row.submittedAt,
      row.receivedAt,
      row.resultSlot,
    ]),
  );
}

/** A stored receipt preserves the person assertion or the time and ID of
 * the explicit confirmation. The remaining binding fields belong to the row. */
export function matchesNotionEvidence(row: PinnedInstruction): boolean {
  let proof: unknown;
  try {
    proof = JSON.parse(row.evidence) as unknown;
  } catch {
    return false;
  }
  if (!Array.isArray(proof) || proof.length !== 8 || JSON.stringify(proof) !== row.evidence)
    return false;
  const [version, at, pinned, fingerprint, kind, creator, id, when] = proof as unknown[];
  if (
    version !== "notion-author-v1" ||
    at !== row.submittedAt ||
    row.submittedAt > row.receivedAt ||
    pinned !== row.instructionVersion ||
    fingerprint !== contentHashOf(row.instruction)
  )
    return false;
  if (kind === "person") return creator === row.submitterId && id === null && when === null;
  if (
    kind !== "automation" ||
    typeof creator !== "string" ||
    !creator.trim() ||
    typeof id !== "string" ||
    !id.trim() ||
    typeof when !== "string"
  )
    return false;
  const parsed = parseUtcInstant(when);
  return (
    parsed.ok &&
    parsed.value === when &&
    row.submittedAt <= parsed.value &&
    parsed.value <= row.receivedAt
  );
}

export const NOTION_DRAFT_TITLE = "Notion submission";
export function notionDraftObjective(receiptId: string) {
  return "Review the registered instruction in receipt " + receiptId;
}

export type NotionDraft = Omit<CreateWorkCommand, "kind" | "source"> & {
  readonly kind: "notion_draft";
  readonly source: { readonly kind: "notion_submission"; readonly receiptId: string };
};
const drafts = new WeakSet<object>();

export function isNotionDraft(value: unknown): value is NotionDraft {
  return typeof value === "object" && value !== null && drafts.has(value);
}

/** Called by the trusted reader with a normalized registration and immutable provider facts.
 * A reference alone, even the same reference in a copied command, cannot authorize creation. */
export function notionDraft(
  registration: {
    readonly projectId: ProjectId;
    readonly workspaceId: string;
    readonly sourceId: string;
    readonly inboxId: string;
    readonly allowedSubmitters: readonly string[];
  },
  row: PinnedInstruction,
): NotionDraft | undefined {
  const { projectId } = registration;
  if (
    !Object.isFrozen(row) ||
    row.kind !== "initial" ||
    row.workspaceId !== registration.workspaceId ||
    row.inboxId !== registration.inboxId ||
    row.sourceId !== registration.sourceId ||
    !registration.allowedSubmitters.includes(row.submitterId) ||
    !matchesNotionEvidence(row)
  )
    return;
  const receiptId = notionReceiptId(projectId, row);
  const command: NotionDraft = Object.freeze({
    kind: "notion_draft",
    projectId,
    meta: Object.freeze({ now: row.receivedAt, actorSource: "adde_self" as const }),
    title: NOTION_DRAFT_TITLE,
    objective: notionDraftObjective(receiptId),
    source: Object.freeze({ kind: "notion_submission" as const, receiptId }),
  });
  drafts.add(command);
  return command;
}
