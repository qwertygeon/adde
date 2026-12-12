import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { parseEntityId, parseProjectId, type Result } from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  insertReceipt,
  makeReceipt,
  matchSubmission,
  parseReceipt,
  parseSubmission,
  recordSubmission,
  WORK_RECEIPT_TABLES,
  type SubmissionMatch,
} from "../../src/workflow/storage/work-receipts.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";

const sqlite = await import("node:sqlite");

function value<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error("invalid fixture ID");
}

const projectId = value(parseProjectId("prj_receipts"));
const workId = value(parseEntityId("work", "wrk_first"));
const commitId = value(parseEntityId("commit", "cmt_first"));
const submittedAt = "2026-12-12T00:00:00.000Z";
const receivedAt = "2026-12-12T00:01:00.000Z";
const nextReceivedAt = "2026-12-12T00:02:00.000Z";

const first = {
  workspaceId: "workspace-01",
  inboxId: "inbox-01",
  submissionId: "submission-01",
  sourceId: "source-01",
  pageId: "page-01",
  kind: "initial",
  submitterId: "author-01",
  evidence: "registered-author-01",
  submittedAt,
  receivedAt,
  instructionVersion: 1,
  instruction: "안내서와 도움말의 명령 예시를 비교해 주세요.\n",
  resultSlot: "result-paragraph-01",
};

const receipt = makeReceipt(projectId, workId, commitId, parseSubmission(first));
const invalidSubmission = expect.objectContaining({ code: "invalid_submission" });
const invalidWorkState = expect.objectContaining({ code: "invalid_work_state" });

function withDb(path: string, action: (db: DatabaseSync) => void): void {
  const db = openWorkflowDatabase(sqlite, path);
  try {
    action(db);
  } finally {
    db.close();
  }
}

function createTables(db: DatabaseSync): void {
  for (const ddl of Object.values(WORK_RECEIPT_TABLES)) db.exec(ddl);
}

function transaction(db: DatabaseSync, action: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    action();
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

function known(match: SubmissionMatch) {
  if (match.kind === "new") throw new Error("expected an existing receipt");
  return match;
}

describe("work submission value validation", () => {
  it("copies the first instruction, normalizes UTC, and fingerprints the original UTF-8 bytes", () => {
    const raw = { ...first, submittedAt: "2026-12-12T00:00:00Z" };
    const submission = parseSubmission(raw);
    raw.instruction = "changed";
    expect(submission).toEqual(first);
    expect(Object.isFrozen(submission)).toBe(true);
    expect(receipt.fingerprint).toBe(createHash("sha256").update(first.instruction).digest("hex"));
    expect(parseReceipt({ ...receipt })).toEqual(receipt);
  });

  it("rejects malformed data and fingerprints without evaluating accessors or proxies", () => {
    let accessed = false;
    const accessor = Object.defineProperty({ ...first }, "evidence", {
      get() {
        accessed = true;
        return first.evidence;
      },
    });
    const proxy = new Proxy(first, {
      ownKeys() {
        accessed = true;
        return Reflect.ownKeys(first);
      },
    });
    for (const invalid of [
      accessor,
      proxy,
      Object.create(first) as unknown,
      { ...first, [Symbol("unknown")]: true },
      { ...first, extra: true },
      { ...first, kind: "followup" },
      { ...first, sourceId: " " },
      { ...first, submitterId: "author\n01" },
      { ...first, evidence: "proof\0suffix" },
      { ...first, instruction: "broken \ud800" },
      { ...first, instruction: "   " },
      { ...first, instructionVersion: 0 },
      { ...first, instructionVersion: 1.25 },
      { ...first, instructionVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...first, instructionVersion: "1" },
      { ...first, receivedAt: "2026-02-30T00:00:00.000Z" },
      { ...first, submittedAt: "2026-12-12T00:00:00+00:00" },
      { ...first, receivedAt: null },
    ])
      expect(() => parseSubmission(invalid)).toThrowError(invalidSubmission);
    expect(accessed).toBe(false);

    for (const invalid of [
      { ...receipt, projectId: "unscoped" },
      { ...receipt, workId: "tsk_other" },
      { ...receipt, commitId: "cmt_bad\0suffix" },
      { ...receipt, submittedAt: "2026-12-12T00:00:00Z" },
      { ...receipt, fingerprint: receipt.fingerprint.toUpperCase() },
      { ...receipt, instruction: "rewritten" },
      { ...receipt, extra: true },
    ])
      expect(() => parseReceipt(invalid)).toThrowError(invalidWorkState);
  });

  it("applies UTF-8 byte limits to IDs, evidence and instruction text", () => {
    const symbol = "🪴";
    const boundary = {
      ...first,
      resultSlot: symbol.repeat(64),
      evidence: symbol.repeat(1024),
      instruction: symbol.repeat(16384),
      instructionVersion: Number.MAX_SAFE_INTEGER,
    };
    expect(parseSubmission(boundary)).toEqual(boundary);
    for (const key of ["resultSlot", "evidence", "instruction"] as const) {
      expect(() => parseSubmission({ ...boundary, [key]: boundary[key] + "a" })).toThrowError(
        invalidSubmission,
      );
    }
  });
});

describe("SQLite work submission receipts", () => {
  it("reopens the first and aliased submissions, returning the unchanged first receipt", ({
    onTestFinished,
  }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    const edited = parseSubmission({
      ...first,
      instructionVersion: 2,
      instruction: "수정한 요청",
      resultSlot: "moved-paragraph",
      receivedAt: nextReceivedAt,
    });
    const alias = parseSubmission({
      ...edited,
      submissionId: "submission-02",
      submitterId: "author-02",
      evidence: "registered-author-02",
      submittedAt: receivedAt,
    });

    withDb(queue, (db) => {
      createTables(db);
      expect(matchSubmission(db, projectId, parseSubmission(first))).toEqual({ kind: "new" });
      transaction(db, () => insertReceipt(db, receipt));
    });
    withDb(queue, (db) => {
      const exact = known(matchSubmission(db, projectId, edited));
      expect(exact).toEqual({ kind: "exact", receipt });
      const match = known(matchSubmission(db, projectId, alias));
      expect(match).toEqual({ kind: "alias", receipt });
      transaction(db, () => {
        recordSubmission(db, projectId, edited, exact);
        recordSubmission(db, projectId, alias, match);
        recordSubmission(db, projectId, alias, match);
      });
    });
    withDb(queue, (db) => {
      const requery = parseSubmission({ ...alias, receivedAt: "2026-12-12T00:03:00.000Z" });
      expect(matchSubmission(db, projectId, requery)).toEqual({ kind: "exact", receipt });
      expect(matchSubmission(db, projectId, parseSubmission(first))).toEqual({
        kind: "exact",
        receipt,
      });
      expect(db.prepare("SELECT count(*) AS n FROM work_receipts").get()).toEqual({ n: 1 });
      expect(
        db
          .prepare(
            `SELECT project_id, workspace_id, inbox_id, submission_id, work_id, source_id, page_id,
        submitter_id, evidence, submitted_at, received_at FROM work_submission_aliases`,
          )
          .all(),
      ).toEqual([
        {
          project_id: projectId,
          workspace_id: alias.workspaceId,
          inbox_id: alias.inboxId,
          submission_id: alias.submissionId,
          work_id: workId,
          source_id: alias.sourceId,
          page_id: alias.pageId,
          submitter_id: alias.submitterId,
          evidence: alias.evidence,
          submitted_at: alias.submittedAt,
          received_at: alias.receivedAt,
        },
      ]);
      expect(db.prepare("SELECT count(*) AS n FROM work_submission_conflicts").get()).toEqual({
        n: 0,
      });
    });
  });

  it("records each changed origin once and keeps the original even when the target already has a work", ({
    onTestFinished,
  }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    const second = parseSubmission({
      ...first,
      submissionId: "submission-other",
      pageId: "page-other",
    });
    const secondReceipt = makeReceipt(
      projectId,
      value(parseEntityId("work", "wrk_other")),
      value(parseEntityId("commit", "cmt_other")),
      second,
    );
    const alias = parseSubmission({ ...first, submissionId: "submission-alias" });
    const changes = [
      { ...first, workspaceId: "workspace-other" },
      { ...first, inboxId: "inbox-other" },
      { ...first, sourceId: "source-other" },
      { ...first, pageId: second.pageId },
      { ...first, submitterId: "author-other" },
      { ...first, evidence: "other-proof" },
      { ...alias, evidence: "other-proof" },
    ].map(parseSubmission);
    withDb(queue, (db) => {
      createTables(db);
      transaction(db, () => {
        insertReceipt(db, receipt);
        insertReceipt(db, secondReceipt);
        recordSubmission(db, projectId, alias, known(matchSubmission(db, projectId, alias)));
      });
      for (const changed of changes) {
        const match = known(matchSubmission(db, projectId, changed));
        expect(match).toEqual({ kind: "conflict", receipt });
        transaction(db, () => recordSubmission(db, projectId, changed, match));
      }
    });
    withDb(queue, (db) => {
      for (const change of changes) {
        const requery = parseSubmission({ ...change, receivedAt: nextReceivedAt });
        const match = known(matchSubmission(db, projectId, requery));
        expect(match).toEqual({ kind: "conflict", receipt });
        transaction(db, () => recordSubmission(db, projectId, requery, match));
      }
      expect(
        db
          .prepare(
            `SELECT submission_id, workspace_id, inbox_id, source_id, page_id, work_id,
        submitter_id, evidence, submitted_at, received_at FROM work_submission_conflicts`,
          )
          .all(),
      ).toHaveLength(changes.length);
      expect(
        db.prepare("SELECT DISTINCT work_id, received_at FROM work_submission_conflicts").all(),
      ).toEqual([{ work_id: workId, received_at: receivedAt }]);
      expect(matchSubmission(db, projectId, parseSubmission(first))).toEqual({
        kind: "exact",
        receipt,
      });
      expect(matchSubmission(db, projectId, alias)).toEqual({ kind: "exact", receipt });
      expect(matchSubmission(db, projectId, second)).toEqual({
        kind: "exact",
        receipt: secondReceipt,
      });
    });
  });

  it("enforces caller transactions, rejects stale decisions, and rolls back pending aliases", () => {
    withDb(":memory:", (db) => {
      createTables(db);
      expect(() => insertReceipt(db, receipt)).toThrowError(invalidWorkState);
      transaction(db, () => insertReceipt(db, receipt));
      const input = parseSubmission({ ...first, submissionId: "submission-02" });
      const match = known(matchSubmission(db, projectId, input));
      expect(() => transaction(db, () => insertReceipt(db, receipt))).toThrowError(
        invalidWorkState,
      );
      expect(() => recordSubmission(db, projectId, input, match)).toThrowError(invalidWorkState);
      expect(() =>
        transaction(db, () =>
          recordSubmission(db, projectId, input, { ...match, kind: "conflict" }),
        ),
      ).toThrowError(invalidWorkState);

      const interrupted = new Error("synthetic interruption before commit");
      expect(() =>
        transaction(db, () => {
          recordSubmission(db, projectId, input, match);
          throw interrupted;
        }),
      ).toThrowError(interrupted);
      expect(matchSubmission(db, projectId, input)).toEqual({ kind: "alias", receipt });
      const anotherProject = value(parseProjectId("prj_other"));
      expect(matchSubmission(db, anotherProject, parseSubmission(first))).toEqual({ kind: "new" });
    });
  });

  it("rejects corrupt persisted fingerprints without exposing stored material", () => {
    withDb(":memory:", (db) => {
      createTables(db);
      transaction(db, () => insertReceipt(db, receipt));
      expect(() =>
        db.exec("UPDATE work_receipts SET evidence = 'proof' || char(0) || 'suffix'"),
      ).toThrow();
      db.prepare("UPDATE work_receipts SET fingerprint = ? WHERE project_id = ?").run(
        "0".repeat(64),
        projectId,
      );
      expect(() => matchSubmission(db, projectId, parseSubmission(first))).toThrowError(
        invalidWorkState,
      );
      expect(() => matchSubmission(db, projectId, parseSubmission(first))).toThrowError(
        /^invalid_work_state$/,
      );
    });
  });
});
