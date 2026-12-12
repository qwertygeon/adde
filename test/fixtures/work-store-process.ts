import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSyncOptions } from "node:sqlite";
import { errCode } from "../../src/shared/errors.js";
import { createWork, parseProjectId } from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import type { EventLogFileIo } from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit, scanEventLog } from "../../src/workflow/storage/event-log.js";
import { initializeStoreSet } from "../../src/workflow/storage/store-initialization.js";
import {
  commitWork,
  findWorkSubmission,
  readWorkStore,
  recoverWorkStore,
  type WorkStoreOptions,
  type WorkSubmission,
} from "../../src/workflow/storage/work-store.js";
import { at, meta, mustOk, testDeps } from "../workflow/domain/helpers/fixtures.js";

const sqlite = await import("node:sqlite");
const [mode] = process.argv.slice(2);
const root = process.cwd();
const projectSlug = "demo";
const options: WorkStoreOptions = {
  configRoot: join(root, "config"),
  vaultRoot: join(root, "vault"),
  projectSlug,
  projectId: mustOk(parseProjectId("prj_processRecovery")),
  storeSetId: "process-test-set",
  setOperation: "clear",
  maxAppendBytes: 4_096,
  maxSegmentBytes: 32_768,
  writeLimits: { maxLineBytes: 4_096, maxCommitBytes: 4_096, maxDepth: 16 },
};
const runtime = join(options.configRoot, "projects", projectSlug, "runtime", "workflow");
const queue = join(runtime, "queue.sqlite");
const projection = join(runtime, "projection.sqlite");
const log = join(
  options.vaultRoot,
  "adde",
  "projects",
  projectSlug,
  "workflow",
  "events",
  "events-0001.jsonl",
);

const partialLength = 23;
const firstWorkTime = at("2026-12-12T00:03:00.000Z");
const retryTime = at("2026-12-12T00:09:00.000Z");
const submission: WorkSubmission = {
  workspaceId: "fixture-workspace",
  inboxId: "fixture-inbox",
  submissionId: "fixture-submission",
  sourceId: "fixture-source",
  pageId: "fixture-page",
  kind: "initial",
  submitterId: "fixture-author",
  evidence: "fixture-author-evidence",
  submittedAt: at("2026-12-12T00:01:00.000Z"),
  receivedAt: at("2026-12-12T00:02:00.000Z"),
  instructionVersion: 1,
  instruction: "안내서 초안을 검토해 주세요.\n",
  resultSlot: "fixture-result-slot",
};

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function creation(seed: string, now: typeof firstWorkTime) {
  const outcome = createWork(testDeps(seed), {
    kind: "create_work",
    meta: meta(now),
    projectId: options.projectId,
    title: "Guide review",
    objective: "Check the guide examples",
    source: { kind: "markdown", documentId: "fixture-managed-note" },
  });
  if (outcome.kind !== "committed") throw new Error(`Unexpected creation: ${outcome.kind}`);
  return outcome;
}

function emit(value: object) {
  writeSync(1, `${JSON.stringify({ pid: process.pid, ...value })}\n`);
}

async function interrupt(boundary: "partial-log" | "projection-commit" | "queue-commit") {
  await mkdir(runtime, { recursive: true });
  await mkdir(dirname(log), { recursive: true });
  const first = {
    type: "store_set_initialized",
    schemaVersion: 1,
    id: "evt_processInitialized",
    occurredAt: "2026-12-12T00:00:00.000Z",
    projectId: options.projectId,
    actorSource: "adde_self",
    correlationId: "fixture-initialization",
    commit: { id: "cmt_processInitialized", index: 1, count: 1 },
    payload: { storeSetId: options.storeSetId },
  };
  mustOk(await initializeStoreSet(sqlite, options, first));
  const basis = mustOk(await readWorkStore(sqlite, options));
  const { commit, aggregate } = creation("original", firstWorkTime);
  const event = commit.events[0];
  if (event?.type !== "work_created") throw new Error("Expected work_created");
  const eventId = event.id;
  const initial = await readFile(log);
  const { bytes } = mustOk(
    prepareEventCommit(commit.events, options.projectId, options.writeLimits),
  );
  function stop(): never {
    emit({
      boundary,
      eventId,
      commitId: commit.id,
      workId: aggregate.work.id,
      initialEnd: initial.length,
      fullEnd: initial.length + bytes.length,
      initialSha256: digest(initial),
      partialSha256: digest(Buffer.concat([initial, bytes.subarray(0, partialLength)])),
      fullSha256: digest(Buffer.concat([initial, bytes])),
    });
    process.exit(79);
  }

  const io: EventLogFileIo | undefined =
    boundary === "partial-log"
      ? {
          async write(file, data, offset) {
            const { bytesWritten } = await file.write(data, offset, partialLength, null);
            if (bytesWritten !== partialLength) throw new Error("Incomplete fixture write");
            return stop();
          },
          sync: (file) => file.sync(),
        }
      : undefined;

  class ObservedDatabase extends sqlite.DatabaseSync {
    constructor(
      private readonly file: string,
      settings?: DatabaseSyncOptions,
    ) {
      super(file, settings);
    }

    override exec(sql: string) {
      super.exec(sql);
      if (sql !== "COMMIT") return;
      if (
        (boundary === "projection-commit" &&
          this.file === projection &&
          this.prepare("SELECT 1 FROM works WHERE id = ?").get(aggregate.work.id)) ||
        (boundary === "queue-commit" &&
          this.file === queue &&
          this.prepare("SELECT 1 FROM work_receipts WHERE commit_id = ?").get(commit.id))
      ) {
        stop();
      }
    }
  }

  const result = await commitWork(
    { DatabaseSync: ObservedDatabase },
    options,
    {
      basis,
      commit,
      expected: null,
      submission,
    },
    io,
  );
  throw new Error(`Expected ${boundary} exit, got ${JSON.stringify(result)}`);
}

function readDb(file: string, queries: Record<string, string>) {
  const db = openWorkflowDatabase(sqlite, file, { readOnly: true });
  try {
    return Object.fromEntries(
      Object.entries(queries).map(([name, sql]) => [name, db.prepare(sql).all()]),
    );
  } finally {
    db.close();
  }
}

async function inspect() {
  const bytes = await readFile(log);
  const scan = scanEventLog(bytes, options.projectId);
  if (scan.issue) throw new Error(JSON.stringify(scan.issue));
  return {
    log: {
      end: bytes.length,
      sha256: digest(bytes),
      partialLength: scan.interruptedLine?.bytes.length ?? 0,
      commits: scan.commits.map(({ id }) => id),
    },
    queue: readDb(queue, {
      position: `SELECT last_applied_event_position AS position, last_applied_event_id AS eventId,
        last_applied_commit_id AS commitId, last_append_end AS end, last_append_sha256 AS sha256
        FROM queue_meta`,
      intents: `SELECT commit_id AS commitId, event_id AS eventId, created_at AS createdAt
        FROM commit_intents`,
      receipts: `SELECT work_id AS workId, commit_id AS commitId, fingerprint,
        submitted_at AS submittedAt, received_at AS receivedAt, instruction FROM work_receipts`,
    }),
    projection: readDb(projection, {
      position: `SELECT last_event_position AS position, last_event_id AS eventId,
        last_commit_id AS commitId FROM projection_meta`,
      works: "SELECT id AS workId, created_at AS createdAt, source_kind AS sourceKind FROM works",
      observations: `SELECT event_id AS eventId, event_type AS type, event_position AS position,
        occurred_at AS occurredAt FROM event_observations ORDER BY event_position`,
    }),
  };
}

async function walSize(file: string) {
  try {
    return (await stat(`${file}-wal`)).size;
  } catch (error) {
    if (errCode(error) === "ENOENT") return 0;
    throw error;
  }
}

async function restart() {
  const wal = { queue: await walSize(queue), projection: await walSize(projection) };
  const before = await inspect();
  const recovery = mustOk(await recoverWorkStore(sqlite, options));
  const found = mustOk(await findWorkSubmission(sqlite, options, submission));
  const recovered = await inspect();
  const firstRetry = mustOk(
    await commitWork(sqlite, options, {
      basis: recovery,
      commit: creation("original", firstWorkTime).commit,
      expected: null,
      submission,
    }),
  );
  const replay = mustOk(
    await commitWork(sqlite, options, {
      basis: recovery,
      commit: creation("retry", retryTime).commit,
      expected: null,
      submission: {
        ...submission,
        instruction: "This redelivery does not replace the original instruction.",
        instructionVersion: 2,
        receivedAt: retryTime,
      },
    }),
  );
  emit({ wal, before, recovery, found, recovered, firstRetry, replay, after: await inspect() });
}

switch (mode) {
  case "partial-log":
  case "projection-commit":
  case "queue-commit":
    await interrupt(mode);
    break;
  case "restart":
    await restart();
    break;
  default:
    throw new Error(`Unrecognized fixture mode: ${mode}`);
}
