import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { matchesNotionEvidence, notionReceiptId, type ProjectId } from "../domain/index.js";
import { isNotionCreation, type StoredWorkflowEvent } from "./event-codec.js";
import { verifiedDraft, type ObservedSubmission } from "./notion-input.js";
import type { WorkHistory } from "./work-history.js";
import { fail, InitializationError } from "./store-files.js";
import {
  checkedProjectId,
  MAX_SUBMISSION_EVIDENCE_BYTES,
  MAX_SUBMISSION_ID_BYTES,
  MAX_SUBMISSION_INSTRUCTION_BYTES,
  parseOrigin,
  parseReceipt,
  parseSubmission,
  sameReceipt,
  storedOrigin,
  type SubmissionOrigin,
  type SubmissionReceipt,
  type WorkSubmission,
} from "./work-receipt-values.js";

export { makeReceipt, parseReceipt, parseSubmission } from "./work-receipt-values.js";
export type { SubmissionReceipt, WorkSubmission } from "./work-receipt-values.js";

function boundedText(column: string, maxBytes: number): string {
  return `${column} TEXT NOT NULL CHECK (length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${maxBytes}
    AND instr(${column}, char(0)) = 0)`;
}

const ORIGIN_SCHEMA = `
  ${boundedText("workspace_id", MAX_SUBMISSION_ID_BYTES)},
  ${boundedText("inbox_id", MAX_SUBMISSION_ID_BYTES)},
  ${boundedText("submission_id", MAX_SUBMISSION_ID_BYTES)},
  ${boundedText("source_id", MAX_SUBMISSION_ID_BYTES)},
  ${boundedText("page_id", MAX_SUBMISSION_ID_BYTES)},
  kind TEXT NOT NULL CHECK (kind = 'initial'),
  ${boundedText("submitter_id", MAX_SUBMISSION_ID_BYTES)},
  ${boundedText("evidence", MAX_SUBMISSION_EVIDENCE_BYTES)},
  ${boundedText("submitted_at", 24)},
  ${boundedText("received_at", 24)}`;
const CONFLICT_IDENTITY = `project_id, submission_id, workspace_id, inbox_id, source_id, page_id,
  kind, submitter_id, evidence`;
const RECEIPT_REFERENCE = `FOREIGN KEY (project_id, work_id) REFERENCES work_receipts(project_id, work_id)`;

export const WORK_RECEIPT_TABLES = {
  work_receipts: `CREATE TABLE work_receipts (
    ${boundedText("project_id", 68)},
    ${boundedText("work_id", 68)},
    ${boundedText("commit_id", 68)},
    ${ORIGIN_SCHEMA},
    instruction_version INTEGER NOT NULL CHECK (instruction_version BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    ${boundedText("instruction", MAX_SUBMISSION_INSTRUCTION_BYTES)},
    ${boundedText("fingerprint", 64)},
    ${boundedText("result_slot", MAX_SUBMISSION_ID_BYTES)},
    PRIMARY KEY (project_id, submission_id),
    UNIQUE (project_id, source_id, page_id, kind),
    UNIQUE (project_id, work_id)
  ) STRICT`,
  work_submission_aliases: `CREATE TABLE work_submission_aliases (
    ${boundedText("project_id", 68)},
    ${boundedText("work_id", 68)},
    ${ORIGIN_SCHEMA},
    PRIMARY KEY (project_id, submission_id),
    ${RECEIPT_REFERENCE}
  ) STRICT`,
  work_submission_conflicts: `CREATE TABLE work_submission_conflicts (
    ${boundedText("project_id", 68)},
    ${boundedText("work_id", 68)},
    ${ORIGIN_SCHEMA},
    PRIMARY KEY (${CONFLICT_IDENTITY}),
    ${RECEIPT_REFERENCE}
  ) STRICT`,
} as const;

export type SubmissionMatch =
  { kind: "new" } | { kind: "exact" | "alias" | "conflict"; receipt: SubmissionReceipt };

type KnownSubmission = Exclude<SubmissionMatch, { kind: "new" }>;
type Row = Record<string, SQLOutputValue>;

const ORIGIN_COLUMNS = `workspace_id, inbox_id, submission_id, source_id, page_id, kind,
  submitter_id, evidence, submitted_at, received_at`;
const ORIGIN_PARAMETERS = "?, ?, ?, ?, ?, ?, ?, ?, ?, ?";
const ORIGIN_SELECT = `workspace_id AS workspaceId, inbox_id AS inboxId,
  submission_id AS submissionId, source_id AS sourceId, page_id AS pageId, kind,
  submitter_id AS submitterId, evidence, submitted_at AS submittedAt, received_at AS receivedAt`;
const RECEIPT_SELECT = `SELECT project_id AS projectId, work_id AS workId, commit_id AS commitId,
  ${ORIGIN_SELECT}, instruction_version AS instructionVersion, instruction, fingerprint,
  result_slot AS resultSlot FROM work_receipts`;

/**
 * Queue-only rows cannot be rebuilt from the log. Bind the complete ordered set to the
 * confirmed cursor so that losing a row cannot silently turn a retry into a new Work.
 * This detects accidental loss, not coordinated changes to both the rows and their digest.
 */
export function receiptDigest(db: DatabaseSync): string | null {
  const hash = createHash("sha256");
  const queries = [
    `${RECEIPT_SELECT} ORDER BY project_id, submission_id`,
    `SELECT project_id, work_id, ${ORIGIN_COLUMNS} FROM work_submission_aliases
       ORDER BY project_id, submission_id`,
    `SELECT project_id, work_id, ${ORIGIN_COLUMNS} FROM work_submission_conflicts
       ORDER BY ${CONFLICT_IDENTITY}`,
  ];
  let any = false;
  for (const [kind, sql] of queries.entries()) {
    for (const row of db.prepare(sql).iterate()) {
      any = true;
      // Fixed SELECT order, UTF-8 text and one safe integer. Newlines in input are escaped.
      hash.update(JSON.stringify([kind, ...Object.values(row)])).update("\n");
    }
  }
  return any ? hash.digest("hex") : null;
}

/** Compare the bytes of all immutable fields, in key order, without loading the entire database. */
export function requireRetainedReceipts(previous: DatabaseSync, current: DatabaseSync): void {
  if (!previous.isTransaction || !current.isTransaction) fail("migration_failed");
  const origin = `project_id, work_id, ${ORIGIN_COLUMNS}`;
  const key = "project_id, submission_id";
  for (const [table, columns, order] of [
    [
      "work_receipts",
      `${origin}, commit_id, instruction_version, instruction, fingerprint, result_slot`,
      key,
    ],
    ["work_submission_aliases", origin, key],
    ["work_submission_conflicts", origin, CONFLICT_IDENTITY],
  ] as const) {
    const fields = columns
      .split(",")
      .map((name) => `CAST(${name.trim()} AS BLOB)`)
      .join(", ");
    const sql = `SELECT ${fields} FROM main.${table} ORDER BY ${order}`;
    const live = current.prepare(sql).iterate();
    try {
      for (const row of previous.prepare(sql).iterate()) {
        // A later insert can precede any older key. Each old row must occur once, unchanged.
        let found = live.next();
        while (!found.done && !isDeepStrictEqual(found.value, row)) found = live.next();
        if (found.done) fail("migration_failed");
      }
    } finally {
      live.return?.();
    }
  }
}

function originValues(origin: SubmissionOrigin): readonly SQLInputValue[] {
  return [
    origin.workspaceId,
    origin.inboxId,
    origin.submissionId,
    origin.sourceId,
    origin.pageId,
    origin.kind,
    origin.submitterId,
    origin.evidence,
    origin.submittedAt,
    origin.receivedAt,
  ];
}

function readOne(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): Row | undefined {
  let rows: Row[];
  try {
    rows = db.prepare(`${sql} LIMIT 2`).all(...params);
  } catch {
    fail("queue_read_failed");
  }
  if (rows.length > 1) fail("invalid_work_state");
  return rows[0];
}

function withReceiptRows<T>(operation: () => T): T {
  try {
    return operation();
  } catch (cause) {
    if (cause instanceof InitializationError && cause.code === "queue_read_failed") throw cause;
    // SQLite and corrupt data errors must not disclose submitted content or receipts.
    return fail("invalid_work_state");
  }
}

/** The generic note path can recover only its original document. */
export function receiptDocumentId(source: unknown): string | null {
  return typeof source === "object" &&
    source !== null &&
    "kind" in source &&
    source.kind === "markdown" &&
    "documentId" in source &&
    typeof source.documentId === "string" &&
    source.documentId.trim().length > 0
    ? source.documentId
    : null;
}

export function receiptForWork(
  db: DatabaseSync,
  projectId: ProjectId,
  workId: string,
): SubmissionReceipt | null {
  return withReceiptRows(() => {
    const row = readOne(
      db,
      RECEIPT_SELECT + " WHERE project_id = ? AND work_id = ?",
      projectId,
      workId,
    );
    return row ? parseReceipt(row) : null;
  });
}

/** Every Notion draft must resolve to its original, project-local receipt. */
export function verifyNotionReceipt(
  event: Extract<StoredWorkflowEvent, { type: "work_created" }>,
  receipt: SubmissionReceipt | null,
): void {
  if (!isNotionCreation(event)) return;
  const { source } = event.payload;
  if (
    !receipt ||
    receipt.workId !== event.workId ||
    receipt.commitId !== event.commit.id ||
    receipt.projectId !== event.projectId ||
    receipt.receivedAt !== event.occurredAt ||
    receipt.submittedAt > receipt.receivedAt ||
    notionReceiptId(receipt.projectId, receipt) !== source.receiptId ||
    !matchesNotionEvidence(receipt)
  )
    fail("store_set_diverged");
}

export function verifyNotionReceipts(db: DatabaseSync, history: WorkHistory): void {
  for (const event of history.events) {
    if (isNotionCreation(event)) {
      verifyNotionReceipt(event, receiptForWork(db, history.projectId, event.payload.workId));
    }
  }
}

function samePage(a: SubmissionOrigin, b: SubmissionOrigin): boolean {
  return a.sourceId === b.sourceId && a.pageId === b.pageId && a.kind === b.kind;
}

function sameAttribution(a: SubmissionOrigin, b: SubmissionOrigin): boolean {
  return (
    samePage(a, b) &&
    a.workspaceId === b.workspaceId &&
    a.inboxId === b.inboxId &&
    a.submitterId === b.submitterId
  );
}

function sameOrigin(a: SubmissionOrigin, b: SubmissionOrigin) {
  return sameAttribution(a, b) && a.evidence === b.evidence;
}

// A note supplies no authoritative provider evidence. Its own stable fields
// still identify the previous row, whether it was a receipt or an alias.
function sameObservedRow(a: SubmissionOrigin, b: SubmissionOrigin) {
  return sameAttribution(a, b) && a.submittedAt === b.submittedAt;
}

function findMatch(
  db: DatabaseSync,
  projectId: ProjectId,
  input: SubmissionOrigin,
  matches = sameOrigin,
): SubmissionMatch {
  const receiptRow = readOne(
    db,
    `${RECEIPT_SELECT} WHERE project_id = ? AND submission_id = ?`,
    projectId,
    input.submissionId,
  );
  const aliasRow = readOne(
    db,
    `SELECT work_id AS workId, ${ORIGIN_SELECT}
    FROM work_submission_aliases WHERE project_id = ? AND submission_id = ?`,
    projectId,
    input.submissionId,
  );
  // The caller serializes writes. Detect a reused submission key across tables on read as well.
  if (receiptRow && aliasRow) fail("invalid_work_state");
  if (receiptRow) {
    const receipt = parseReceipt(receiptRow);
    return { kind: matches(receipt, input) ? "exact" : "conflict", receipt };
  }
  if (aliasRow) {
    const alias = storedOrigin(aliasRow);
    const workId = aliasRow["workId"];
    if (typeof workId !== "string") fail("invalid_work_state");
    const receipt = receiptForWork(db, projectId, workId);
    if (!receipt || !samePage(alias, receipt)) fail("invalid_work_state");
    return { kind: matches(alias, input) ? "exact" : "conflict", receipt };
  }
  const page = readOne(
    db,
    `${RECEIPT_SELECT} WHERE project_id = ? AND source_id = ? AND page_id = ? AND kind = ?`,
    projectId,
    input.sourceId,
    input.pageId,
    input.kind,
  );
  return page ? { kind: "alias", receipt: parseReceipt(page) } : { kind: "new" };
}

// The note and its generic aliases predate authenticated Notion intake. Their
// evidence is opaque, even if it happens to spell a current provider assertion.
// Use a distinct storage key outside the external ID alphabet. The unabridged
// ID stays in the evidence and the queue digest covers both representations.
function verifiedAliasKey(id: string): string {
  return "\u001fnotion-link-v1:" + createHash("sha256").update(id).digest("hex");
}

function verifiedAlias(
  db: DatabaseSync,
  projectId: ProjectId,
  data: SubmissionOrigin,
): KnownSubmission | undefined {
  const row = readOne(
    db,
    `SELECT work_id AS workId, ${ORIGIN_SELECT}
    FROM work_submission_aliases WHERE project_id = ? AND submission_id = ?`,
    projectId,
    verifiedAliasKey(data.submissionId),
  );
  if (!row) return;
  const workId = row["workId"],
    raw = row["evidence"];
  if (typeof workId !== "string" || typeof raw !== "string") fail("invalid_work_state");
  const proof: unknown = JSON.parse(raw);
  if (
    !Array.isArray(proof) ||
    proof.length !== 3 ||
    proof[0] !== data.submissionId ||
    proof[1] !== workId ||
    JSON.stringify(proof) !== raw
  )
    fail("invalid_work_state");
  const origin = storedOrigin({
    ...row,
    submissionId: data.submissionId,
    evidence: proof[2] as unknown,
  });
  const receipt = receiptForWork(db, projectId, workId);
  if (
    !receipt ||
    !samePage(origin, receipt) ||
    origin.workspaceId !== receipt.workspaceId ||
    origin.inboxId !== receipt.inboxId
  )
    fail("invalid_work_state");
  return {
    kind:
      sameOrigin(origin, data) && origin.submittedAt === data.submittedAt ? "exact" : "conflict",
    receipt,
  };
}

/** An existing note can own the target, but cannot establish that Notion was checked. */
function observedMatch(
  db: DatabaseSync,
  history: WorkHistory,
  row: ObservedSubmission,
): SubmissionMatch {
  const data = parseOrigin(row.origin);
  const { projectId } = history;
  const link = verifiedAlias(db, projectId, data);
  const found = link ?? findMatch(db, projectId, data, sameObservedRow);
  if (found.kind === "new") return found;
  const { receipt } = found;
  const work = history.works.get(receipt.workId);
  if (!work || work.creationId !== receipt.commitId) fail("store_set_diverged");
  const source = work.aggregate.work.source;
  if (source.kind !== "notion_submission" && receiptDocumentId(source) === null)
    fail("store_set_diverged");
  if (link) return link;
  if (
    found.kind === "conflict" ||
    !samePage(receipt, data) ||
    receipt.workspaceId !== data.workspaceId ||
    receipt.inboxId !== data.inboxId
  )
    return { kind: "conflict", receipt };
  if (receipt.submissionId === data.submissionId) {
    if (source.kind === "notion_submission")
      return { kind: sameOrigin(receipt, data) ? "exact" : "conflict", receipt };
    if (receipt.instructionVersion !== row.version || receipt.fingerprint !== row.fingerprint)
      return { kind: "conflict", receipt };
  }
  return { kind: "alias", receipt };
}

/** Runs entirely in the caller's queue transaction after the store and log checks. */
export function matchOrigin(
  db: DatabaseSync,
  history: WorkHistory,
  row: ObservedSubmission,
): SubmissionMatch {
  return withReceiptRows(() => observedMatch(db, history, row));
}

export function recordNotionLink(
  db: DatabaseSync,
  history: WorkHistory,
  row: ObservedSubmission,
  verified: WorkSubmission,
  expected: SubmissionReceipt,
) {
  const { projectId } = history;
  if (verifiedDraft(verified, row)?.projectId !== projectId) fail("invalid_submission");
  const match = matchOrigin(db, history, row);
  if (!db.isTransaction || match.kind !== "alias" || !sameReceipt(match.receipt, expected))
    fail("invalid_work_state");
  const evidence = JSON.stringify([verified.submissionId, expected.workId, verified.evidence]);
  const storage = { ...verified, submissionId: verifiedAliasKey(verified.submissionId), evidence };
  withReceiptRows(() => {
    insertOrigin(db, projectId, expected.workId, storage, "alias");
    if (observedMatch(db, history, row).kind !== "exact") fail("invalid_work_state");
  });
}

export function matchSubmission(
  db: DatabaseSync,
  projectId: ProjectId,
  input: WorkSubmission,
): SubmissionMatch {
  const data = parseSubmission(input);
  const id = checkedProjectId(projectId);
  const found = withReceiptRows(() => findMatch(db, id, data));
  const confirmed = withReceiptRows(() => verifiedAlias(db, id, data));
  if (confirmed) {
    // Preserve prior note outcomes without allowing new writes to an authenticated alias.
    if (found.kind === "new" || confirmed.receipt.workId !== found.receipt.workId)
      fail("invalid_submission");
    if (
      found.kind !== "exact" &&
      !(
        found.kind === "conflict" &&
        withReceiptRows(() => recordedConflict(db, id, data, found.receipt))
      )
    )
      fail("invalid_submission");
  }
  return found;
}

/** Insert the first receipt inside the caller's queue transaction. */
export function insertReceipt(db: DatabaseSync, input: SubmissionReceipt): void {
  const receipt = parseReceipt(input);
  withReceiptRows(() => {
    if (
      !db.isTransaction ||
      verifiedAlias(db, receipt.projectId, receipt) ||
      findMatch(db, receipt.projectId, receipt).kind !== "new"
    )
      fail("invalid_work_state");
    const result = db
      .prepare(
        `INSERT INTO work_receipts
      (project_id, work_id, commit_id, ${ORIGIN_COLUMNS}, instruction_version, instruction, fingerprint, result_slot)
      VALUES (?, ?, ?, ${ORIGIN_PARAMETERS}, ?, ?, ?, ?)`,
      )
      .run(
        receipt.projectId,
        receipt.workId,
        receipt.commitId,
        ...originValues(receipt),
        receipt.instructionVersion,
        receipt.instruction,
        receipt.fingerprint,
        receipt.resultSlot,
      );
    if (result.changes !== 1) fail("invalid_work_state");
  });
}

function recordedConflict(
  db: DatabaseSync,
  projectId: ProjectId,
  input: SubmissionOrigin,
  receipt: SubmissionReceipt,
): boolean {
  const row = readOne(
    db,
    `SELECT work_id AS workId, ${ORIGIN_SELECT} FROM work_submission_conflicts
    WHERE project_id = ? AND submission_id = ? AND workspace_id = ? AND inbox_id = ?
      AND source_id = ? AND page_id = ? AND kind = ? AND submitter_id = ? AND evidence = ?`,
    projectId,
    input.submissionId,
    input.workspaceId,
    input.inboxId,
    input.sourceId,
    input.pageId,
    input.kind,
    input.submitterId,
    input.evidence,
  );
  if (row) {
    storedOrigin(row);
    if (row["workId"] !== receipt.workId) fail("invalid_work_state");
    return true;
  }
  return false;
}

/** Recheck the observation under the queue lock. Replays need no permission to append. */
export function recordSubmission(
  db: DatabaseSync,
  projectId: ProjectId,
  input: WorkSubmission,
  match: KnownSubmission,
  allowAppend = true,
): "known" | "stale" | "recorded" {
  return recordKnownOrigin(db, projectId, parseSubmission(input), match, allowAppend);
}

/** A registered row with a conflicting binding never supplies a replacement snapshot. */
export function recordConflict(
  db: DatabaseSync,
  history: WorkHistory,
  row: ObservedSubmission,
  match: KnownSubmission,
) {
  const { projectId } = history;
  const data = parseOrigin(row.origin);
  if (!db.isTransaction || match.kind !== "conflict") fail("invalid_submission");
  return withReceiptRows(() => {
    const current = observedMatch(db, history, row);
    if (current.kind !== "conflict" || !sameReceipt(match.receipt, current.receipt))
      fail("invalid_work_state");
    if (recordedConflict(db, projectId, data, match.receipt)) return "known";
    insertOrigin(db, projectId, match.receipt.workId, data, "conflict");
    return "recorded";
  });
}

function insertOrigin(
  db: DatabaseSync,
  projectId: ProjectId,
  workId: string,
  data: SubmissionOrigin,
  kind: "alias" | "conflict",
) {
  const insert =
    kind === "conflict"
      ? `INSERT INTO work_submission_conflicts
      (project_id, work_id, ${ORIGIN_COLUMNS}) VALUES (?, ?, ${ORIGIN_PARAMETERS})`
      : `INSERT INTO work_submission_aliases
      (project_id, work_id, ${ORIGIN_COLUMNS}) VALUES (?, ?, ${ORIGIN_PARAMETERS})`;
  if (db.prepare(insert).run(projectId, workId, ...originValues(data)).changes !== 1)
    fail("invalid_work_state");
}

function recordKnownOrigin(
  db: DatabaseSync,
  projectId: ProjectId,
  data: SubmissionOrigin,
  match: KnownSubmission,
  allowAppend: boolean,
): "known" | "stale" | "recorded" {
  const expected = parseReceipt(match.receipt);
  return withReceiptRows(() => {
    if (!db.isTransaction) fail("invalid_work_state");
    const current = findMatch(db, checkedProjectId(projectId), data);
    if (current.kind === "new" || !sameReceipt(current.receipt, expected))
      fail("invalid_work_state");
    if (current.kind === "exact" && match.kind === "alias") return "known";
    if (current.kind !== match.kind) fail("invalid_work_state");
    if (current.kind === "exact") return "known";
    if (current.kind === "conflict" && recordedConflict(db, projectId, data, current.receipt))
      return "known";
    if (!allowAppend) return "stale";
    if (verifiedAlias(db, projectId, data)) fail("invalid_work_state");
    insertOrigin(db, projectId, current.receipt.workId, data, current.kind);
    return "recorded";
  });
}
