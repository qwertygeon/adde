import type { TestContext } from "vitest";
import { contentHashOf } from "../../../src/workflow/domain/index.js";
import {
  createNotionIntake,
  type NotionHost,
  type NotionFailure,
} from "../../../src/workflow/storage/notion-intake.js";
import type {
  NotionPage,
  NotionSubmissionRow,
} from "../../../src/workflow/storage/notion-input.js";
import { at, testDeps } from "../domain/helpers/fixtures.js";
import { database, now, original, projectId, sqlite, workStore } from "./control-store.js";

export const registration = {
  projectId,
  workspaceId: "demo",
  sourceId: "manuals",
  inboxId: "inbox",
  allowedSubmitters: ["author", "second"],
};

export function initialRow(id = "first"): NotionSubmissionRow {
  return {
    projectId,
    workspaceId: "demo",
    sourceId: "manuals",
    inboxId: "inbox",
    submissionId: id,
    pages: ["guide"],
    kind: "initial",
    explicit: true,
    submitterId: "author",
    createdBy: { kind: "person", id: "author" },
    submittedAt: now,
    instructionVersion: 1,
    fingerprint: contentHashOf(original.instruction),
    confirmation: null,
  };
}

export function automatedRow(id = "first") {
  const row = initialRow(id);
  return {
    ...row,
    createdBy: { kind: "automation", id: "example-bot" },
    confirmation: {
      kind: "person",
      id: "confirmation-" + id,
      userId: "author",
      workspaceId: "demo",
      inboxId: "inbox",
      submissionId: id,
      sourceId: "manuals",
      pageId: "guide",
      instructionVersion: 1,
      fingerprint: row.fingerprint,
      confirmedAt: at("2026-12-12T00:00:00.600Z"),
    },
  } as const satisfies NotionSubmissionRow;
}

export function initialPage(): NotionPage {
  return {
    projectId,
    workspaceId: "demo",
    sourceId: "manuals",
    pageId: "guide",
    instructionVersion: 1,
    instruction: original.instruction,
    resultSlot: "guide-result",
    revisionBefore: "seen-1",
    revisionAfter: "seen-1",
  };
}

export type NotionFixture = Awaited<ReturnType<typeof notionFixture>>;
export async function notionFixture(t: TestContext) {
  const s = await workStore(t);
  const diagnostics: NotionFailure[] = [];
  const seen = { pages: 0, submissions: 0 };
  const host: NotionHost = {
    registration,
    deps: testDeps("Intake"),
    clock: () => original.receivedAt,
    readSubmission: async (id) => {
      seen.submissions++;
      return initialRow(id);
    },
    readPage: async () => {
      seen.pages++;
      return initialPage();
    },
    diagnose: async (reason) => {
      diagnostics.push(reason);
    },
  };
  const intake = (override: Partial<NotionHost> = {}) =>
    createNotionIntake(sqlite, s.options, { ...host, ...override });
  const counts = () =>
    database(s.queue, (db) =>
      db
        .prepare(
          `SELECT
    (SELECT count(*) FROM work_receipts) AS receipts,
    (SELECT count(*) FROM work_submission_aliases) AS aliases,
    (SELECT count(*) FROM work_submission_conflicts) AS conflicts,
    (SELECT count(*) FROM commit_intents) AS pending`,
        )
        .get(),
    );
  return { ...s, diagnostics, host, intake, counts, seen };
}
