import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "vitest";
import { createWork, executeCommand, parseProjectId } from "../../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../../src/workflow/sqlite.js";
import { initializeStoreSet } from "../../../src/workflow/storage/store-initialization.js";
import {
  commitWork,
  readWorkStore,
  type WorkStoreOptions,
  type WorkStoreSnapshot,
  type WorkSubmission,
} from "../../../src/workflow/storage/work-store.js";
import { openTestDirectory } from "../../helpers/owned-test-directory.js";
import { at, mustCommit, mustOk, testDeps } from "../domain/helpers/fixtures.js";

export const sqlite = await import("node:sqlite");
export const projectId = mustOk(parseProjectId("prj_Guides"));
export const storeSetId = "guide-set";
export const now = at("2026-12-12T00:00:00.000Z");
export const original: WorkSubmission = {
  workspaceId: "demo",
  inboxId: "inbox",
  submissionId: "guide",
  sourceId: "manuals",
  pageId: "guide",
  kind: "initial",
  submitterId: "author",
  evidence: "test",
  submittedAt: now,
  receivedAt: at("2026-12-12T00:00:01.000Z"),
  instructionVersion: 1,
  instruction: "안내서 예제와 도움말을 비교합니다.\n🙂",
  resultSlot: "guide-result",
};

export function database<T>(path: string, action: (db: DatabaseSync) => T, readOnly = true): T {
  const db = openWorkflowDatabase(sqlite, path, { readOnly });
  try {
    return action(db);
  } finally {
    db.close();
  }
}

export function newWork(basis: WorkStoreSnapshot, name = "Guide", submission = original) {
  const deps = testDeps(name);
  const created = mustCommit(
    createWork(deps, {
      kind: "create_work",
      projectId,
      source: { kind: "markdown", documentId: "review-" + name },
      title: "Help",
      objective: "Check the example",
      correlationId: "guide-" + name,
      meta: { now, actorSource: "human_local", actor: { kind: "user", id: "reviewer" } },
    }),
  );
  const expected = {
    revision: created.aggregate.work.revision,
    commitSeq: created.aggregate.commitSeq,
  };
  const planning = mustCommit(
    executeCommand(deps, created.aggregate, {
      kind: "start_planning",
      expectedRevision: expected.revision,
      meta: { now, actorSource: "adde_self" },
    }),
  );
  return {
    creation: { basis, commit: created.commit, expected: null, submission },
    created: created.aggregate,
    plan: (prior: WorkStoreSnapshot) => ({ basis: prior, commit: planning.commit, expected }),
    planned: planning.aggregate,
  };
}

export async function workStore(context: TestContext) {
  const root = await realpath(openTestDirectory(context.onTestFinished));
  const configRoot = join(root, "config");
  const vaultRoot = join(root, "vault");
  const projectSlug = "example";
  const runtime = join(configRoot, "projects", projectSlug, "runtime", "workflow");
  const log = join(
    vaultRoot,
    "adde",
    "projects",
    projectSlug,
    "workflow",
    "events",
    "events-0001.jsonl",
  );
  await mkdir(runtime, { recursive: true });
  await mkdir(dirname(log), { recursive: true });
  const options: WorkStoreOptions = {
    configRoot,
    vaultRoot,
    projectSlug,
    projectId,
    storeSetId,
    setOperation: "clear",
    maxAppendBytes: 8192,
    maxSegmentBytes: 65536,
    writeLimits: { maxLineBytes: 4096, maxCommitBytes: 8192, maxDepth: 12 },
  };
  mustOk(
    await initializeStoreSet(sqlite, options, {
      schemaVersion: 1,
      id: "evt_start",
      occurredAt: now,
      type: "store_set_initialized",
      projectId,
      actorSource: "adde_self",
      correlationId: "start",
      commit: { id: "cmt_start", index: 1, count: 1 },
      payload: { storeSetId },
    }),
  );
  const read = async () => mustOk(await readWorkStore(sqlite, options));
  const create = async () => {
    const task = newWork(await read());
    const result = mustOk(await commitWork(sqlite, options, task.creation));
    return { ...task, result, basis: await read() };
  };
  return {
    options,
    root,
    runtime,
    queue: join(runtime, "queue.sqlite"),
    projection: join(runtime, "projection.sqlite"),
    log,
    read,
    create,
  };
}
