import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ProjectId } from "../domain/index.js";
import { fail } from "./store-files.js";
import {
  checkedProjectId,
  MAX_SUBMISSION_EVIDENCE_BYTES,
  MAX_SUBMISSION_ID_BYTES,
  MAX_SUBMISSION_INSTRUCTION_BYTES,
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
  const rows = db.prepare(`${sql} LIMIT 2`).all(...params);
  if (rows.length > 1) fail("invalid_work_state");
  return rows[0];
}

function withReceiptRows<T>(operation: () => T): T {
  try {
    return operation();
  } catch {
    // SQLite and corrupt data errors must not disclose submitted content or receipts.
    return fail("invalid_work_state");
  }
}

/** A receipt always belongs to the original managed-note creation. */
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

function samePage(a: SubmissionOrigin, b: SubmissionOrigin): boolean {
  return a.sourceId === b.sourceId && a.pageId === b.pageId && a.kind === b.kind;
}

function sameOrigin(a: SubmissionOrigin, b: SubmissionOrigin): boolean {
  return (
    samePage(a, b) &&
    a.workspaceId === b.workspaceId &&
    a.inboxId === b.inboxId &&
    a.submitterId === b.submitterId &&
    a.evidence === b.evidence
  );
}

function findMatch(db: DatabaseSync, projectId: ProjectId, input: WorkSubmission): SubmissionMatch {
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
    return { kind: sameOrigin(receipt, input) ? "exact" : "conflict", receipt };
  }
  if (aliasRow) {
    const alias = storedOrigin(aliasRow);
    const workId = aliasRow["workId"];
    if (typeof workId !== "string") fail("invalid_work_state");
    const receipt = receiptForWork(db, projectId, workId);
    if (!receipt || !samePage(alias, receipt)) fail("invalid_work_state");
    return { kind: sameOrigin(alias, input) ? "exact" : "conflict", receipt };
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

export function matchSubmission(
  db: DatabaseSync,
  projectId: ProjectId,
  input: WorkSubmission,
): SubmissionMatch {
  const data = parseSubmission(input);
  return withReceiptRows(() => findMatch(db, checkedProjectId(projectId), data));
}

/** Insert the first receipt inside the caller's queue transaction. */
export function insertReceipt(db: DatabaseSync, input: SubmissionReceipt): void {
  const receipt = parseReceipt(input);
  withReceiptRows(() => {
    if (!db.isTransaction || findMatch(db, receipt.projectId, receipt).kind !== "new")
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
  input: WorkSubmission,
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
  const data = parseSubmission(input);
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
    const insert =
      current.kind === "conflict"
        ? `INSERT INTO work_submission_conflicts
        (project_id, work_id, ${ORIGIN_COLUMNS}) VALUES (?, ?, ${ORIGIN_PARAMETERS})`
        : `INSERT INTO work_submission_aliases
        (project_id, work_id, ${ORIGIN_COLUMNS}) VALUES (?, ?, ${ORIGIN_PARAMETERS})`;
    const result = db.prepare(insert).run(projectId, current.receipt.workId, ...originValues(data));
    if (result.changes !== 1) fail("invalid_work_state");
    return "recorded";
  });
}
