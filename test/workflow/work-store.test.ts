import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdir, readFile, readdir, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  createWork,
  executeCommand,
  parseProjectId,
  type WorkSource,
} from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { type EventLogFileIo } from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit } from "../../src/workflow/storage/event-log.js";
import { configureInitializationDb } from "../../src/workflow/storage/store-schema.js";
import { initializeStoreSet } from "../../src/workflow/storage/store-initialization.js";
import { readHistory } from "../../src/workflow/storage/work-history.js";
import {
  persistWorkIntent,
  prepareWorkIntent,
  readBoundary,
} from "../../src/workflow/storage/work-intent.js";
import { makeReceipt } from "../../src/workflow/storage/work-receipts.js";
import {
  commitWork,
  findWorkSubmission,
  linkWorkSubmission,
  readWorkStore,
  recoverWorkStore,
  type WorkStoreOptions,
  type WorkStoreSnapshot,
  type WorkSubmission,
} from "../../src/workflow/storage/work-store.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";
import { at, mustCommit, mustOk, testDeps } from "./domain/helpers/fixtures.js";

const sqlite = await import("node:sqlite");
const projectId = mustOk(parseProjectId("prj_WorkStore"));
const storeSetId = "local-store";
const now = at("2026-12-12T00:00:00.000Z");
const submission: WorkSubmission = {
  workspaceId: "workspace",
  inboxId: "inbox",
  submissionId: "first",
  sourceId: "manuals",
  pageId: "guide",
  kind: "initial",
  submitterId: "author",
  evidence: "synthetic",
  submittedAt: now,
  receivedAt: at("2026-12-12T00:00:05.000Z"),
  instructionVersion: 1,
  instruction: "안내서와 사용 예시를 비교합니다.\n🙂",
  resultSlot: "first-result",
};
const changed = {
  ...submission,
  instruction: "edited",
  instructionVersion: 2,
  resultSlot: "edited-result",
  receivedAt: at("2026-12-12T00:01:10.000Z"),
};

function decision(
  basis: WorkStoreSnapshot,
  seed = "Storage",
  source: WorkSource = { kind: "markdown", documentId: "guide-note" },
  deps = testDeps(seed),
) {
  const created = mustCommit(
    createWork(deps, {
      kind: "create_work",
      projectId,
      source,
      title: "가이드 확인",
      objective: "예시 대조",
      correlationId: "origin-" + seed,
      meta: { now, actorSource: "human_local", actor: { kind: "user", id: "fixture" } },
    }),
  );
  const planned = mustCommit(
    executeCommand(deps, created.aggregate, {
      kind: "start_planning",
      expectedRevision: created.aggregate.work.revision,
      meta: { now, actorSource: "adde_self" },
    }),
  );
  const expected = {
    revision: created.aggregate.work.revision,
    commitSeq: created.aggregate.commitSeq,
  };
  const create = { basis, commit: created.commit, expected: null, submission };
  return {
    create,
    created,
    planned,
    plan: { basis, commit: planned.commit, expected },
    id: created.aggregate.work.id,
  };
}

function database<T>(file: string, use: (db: DatabaseSync) => T, readOnly = true): T {
  const db = openWorkflowDatabase(sqlite, file, { readOnly });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

async function fixture(context: TestContext) {
  const root = await realpath(openTestDirectory(context.onTestFinished));
  const configRoot = join(root, "config"),
    vaultRoot = join(root, "vault");
  const runtime = join(configRoot, "projects", "example", "runtime", "workflow");
  const queue = join(runtime, "queue.sqlite"),
    projection = join(runtime, "projection.sqlite");
  const log = join(
    vaultRoot,
    "adde",
    "projects",
    "example",
    "workflow",
    "events",
    "events-0001.jsonl",
  );
  await mkdir(runtime, { recursive: true });
  await mkdir(dirname(log), { recursive: true });
  const options: WorkStoreOptions = {
    configRoot,
    vaultRoot,
    projectSlug: "example",
    projectId,
    storeSetId,
    setOperation: "clear",
    maxAppendBytes: 4096,
    maxSegmentBytes: 32768,
    writeLimits: { maxLineBytes: 2048, maxCommitBytes: 4096, maxDepth: 12 },
  };
  const initial = mustOk(
    await initializeStoreSet(sqlite, options, {
      schemaVersion: 1,
      type: "store_set_initialized",
      projectId,
      id: "evt_Initial",
      occurredAt: now,
      actorSource: "adde_self",
      correlationId: "initial",
      commit: { id: "cmt_Initial", index: 1, count: 1 },
      payload: { storeSetId },
    }),
  );
  if (initial.kind === "absent") throw new Error("no store");
  const prefix = await readFile(log);
  const counts = () => ({
    ...database(queue, (db) =>
      db
        .prepare(
          `SELECT
      (SELECT count(*) FROM commit_intents) intents,
      (SELECT count(*) FROM work_receipts) receipts,
      (SELECT count(*) FROM work_submission_aliases) aliases,
      (SELECT count(*) FROM work_submission_conflicts) conflicts,
      last_applied_event_position AS position, last_append_end AS end FROM queue_meta`,
        )
        .get(),
    ),
    ...database(projection, (db) =>
      db
        .prepare(
          `SELECT
      (SELECT count(*) FROM works) works,
      (SELECT count(*) FROM event_observations) observations,
      last_event_position AS applied FROM projection_meta`,
        )
        .get(),
    ),
  });
  const current = async () => mustOk(await readWorkStore(sqlite, options));
  return {
    options,
    queue,
    projection,
    log,
    prefix,
    counts,
    initial,
    current,
    basis: await current(),
  };
}

async function pendingFixture(context: TestContext) {
  const f = await fixture(context);
  const { create, plan, id } = decision(f.basis);
  const first = create.commit.events[0],
    second = plan.commit.events[0];
  if (!first || !second) throw new Error("missing fixture events");
  const bytes = mustOk(
    prepareEventCommit(
      [
        { ...first, commit: { ...first.commit, count: 2 } },
        { ...second, commit: { ...first.commit, index: 2, count: 2 } },
      ],
      projectId,
    ),
  ).bytes;
  const receipt = makeReceipt(projectId, id, create.commit.id, submission);
  const full = Buffer.concat([f.prefix, bytes]);
  database(
    f.queue,
    (db) => {
      configureInitializationDb(db, "queue");
      const base = readBoundary(db, f.options);
      const intent = prepareWorkIntent(
        base,
        readHistory(f.prefix, projectId, storeSetId),
        readHistory(full, projectId, storeSetId),
        bytes,
        receipt,
      );
      persistWorkIntent(db, intent);
    },
    false,
  );
  return { ...f, receipt, bytes, full, lf: bytes.indexOf(10) + 1 };
}

const write: EventLogFileIo["write"] = async (file, bytes, offset) =>
  (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;

describe("local work commit and confirmed receipt", () => {
  it("orders creation and planning while preserving a single confirmed boundary across multiple Works", async (context) => {
    const f = await fixture(context);
    const { create, created, id } = decision(f.basis);
    const first = mustOk(await commitWork(sqlite, f.options, create));
    expect(first).toMatchObject({
      kind: "committed",
      workId: id,
      commitId: create.commit.id,
      receipt: {
        ...submission,
        projectId,
        workId: id,
        commitId: create.commit.id,
        fingerprint: createHash("sha256").update(submission.instruction).digest("hex"),
      },
    });
    expect(mustOk(await readWorkStore(sqlite, f.options)).works).toEqual([created.aggregate]);
    const other = decision(await f.current(), "Other");
    mustOk(
      await commitWork(sqlite, f.options, {
        basis: other.create.basis,
        commit: other.create.commit,
        expected: null,
      }),
    );
    const basis = await f.current();
    const work = basis.works.find((item) => item.work.id === id);
    if (!work) throw new Error("missing initial work");
    const planned = mustCommit(
      executeCommand(testDeps("NewPlan"), work, {
        kind: "start_planning",
        expectedRevision: work.work.revision,
        meta: { now, actorSource: "adde_self" },
      }),
    );
    const plan = {
      basis,
      commit: planned.commit,
      expected: { revision: work.work.revision, commitSeq: work.commitSeq },
    };
    mustOk(await commitWork(sqlite, f.options, plan));
    expect(mustOk(await commitWork(sqlite, f.options, plan)).kind).toBe("replayed");
    const persisted = mustOk(await recoverWorkStore(sqlite, f.options));
    expect(persisted.works).toEqual([planned.aggregate, other.created.aggregate]);
    expect(persisted.anchor).toMatchObject({
      lastCommitId: plan.commit.id,
      end: (await readFile(f.log)).length,
    });
    expect(f.counts()).toMatchObject({
      intents: 0,
      works: 2,
      observations: 4,
      position: 3,
      applied: 3,
      receipts: 1,
    });
    expect(
      database(f.projection, (db) =>
        db.prepare("SELECT source_ref, state, revision FROM works WHERE id=?").get(id),
      ),
    ).toMatchObject({
      source_ref: "guide-note",
      state: "PLANNING",
      revision: planned.aggregate.work.revision,
    });
    expect(mustOk(await findWorkSubmission(sqlite, f.options, changed))).toEqual({
      kind: "exact",
      receipt: first.receipt,
    });
  });

  it("preserves the original result on replay, another row, changed provenance and a lost reply", async (context) => {
    const f = await fixture(context);
    const first = mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
    const log = await readFile(f.log);
    expect(
      mustOk(
        await commitWork(sqlite, f.options, {
          ...decision(f.basis, "Repeat").create,
          submission: changed,
        }),
      ),
    ).toEqual({ ...first, kind: "replayed" });
    const alias = { ...changed, submissionId: "second", submitterId: "another" };
    expect(mustOk(await linkWorkSubmission(sqlite, f.options, alias))).toEqual({
      ...first,
      kind: "linked",
    });
    expect(mustOk(await linkWorkSubmission(sqlite, f.options, alias))).toEqual({
      ...first,
      kind: "replayed",
    });
    const conflict = { ...alias, sourceId: "other" };
    for (let i = 0; i < 2; i++) {
      expect(mustOk(await linkWorkSubmission(sqlite, f.options, conflict))).toEqual({
        ...first,
        kind: "conflict",
      });
      mustOk(await recoverWorkStore(sqlite, f.options));
    }
    expect(mustOk(await findWorkSubmission(sqlite, f.options, alias))).toEqual({
      kind: "exact",
      receipt: first.receipt,
    });
    expect(mustOk(await findWorkSubmission(sqlite, f.options, conflict))).toEqual({
      kind: "conflict",
      receipt: first.receipt,
    });
    expect(
      mustOk(
        await linkWorkSubmission(sqlite, f.options, {
          ...alias,
          pageId: "new",
          submissionId: "new",
        }),
      ),
    ).toBeNull();
    expect(await readFile(f.log)).toEqual(log);
    expect(f.counts()).toMatchObject({
      works: 1,
      observations: 2,
      receipts: 1,
      aliases: 1,
      conflicts: 1,
      position: 1,
    });
  });

  it("refuses an unsealed commit, a non-note receipt and stale aggregate decisions", async (context) => {
    const f = await fixture(context);
    const { create, plan } = decision(f.basis);
    expect(
      await commitWork(sqlite, f.options, { ...create, commit: { ...create.commit } }),
    ).toMatchObject({ error: "invalid_commit" });
    expect(
      await commitWork(sqlite, f.options, decision(f.basis, "Cli", { kind: "cli" }).create),
    ).toMatchObject({ error: "invalid_submission" });
    expect(await commitWork(sqlite, f.options, plan)).toMatchObject({ error: "stale_work_base" });
    expect(f.counts()).toMatchObject({ works: 0, receipts: 0, intents: 0 });
    expect(await readFile(f.log)).toEqual(f.prefix);
    mustOk(await commitWork(sqlite, f.options, create));
    for (const field of ["revision", "commitSeq"] as const) {
      expect(
        await commitWork(sqlite, f.options, {
          ...plan,
          basis: await f.current(),
          expected: { ...plan.expected, [field]: 0 },
        }),
      ).toMatchObject({ error: "stale_work_base" });
    }
    const other = decision(await f.current(), "Cli", { kind: "cli" }).create;
    mustOk(
      await commitWork(sqlite, f.options, {
        basis: other.basis,
        commit: other.commit,
        expected: null,
      }),
    );
    expect(f.counts()).toMatchObject({ works: 2, receipts: 1, intents: 0 });
  });

  it("reserves the exact remaining segment capacity before recording any intent", async (context) => {
    const f = await fixture(context);
    const { create } = decision(f.basis);
    const bytes = mustOk(prepareEventCommit(create.commit.events, projectId)).bytes;
    const end = f.prefix.length + bytes.length;
    const options = { ...f.options, maxAppendBytes: bytes.length, maxSegmentBytes: end - 1 };
    expect(await commitWork(sqlite, options, create)).toMatchObject({ error: "append_limit" });
    expect(f.counts()).toMatchObject({
      works: 0,
      receipts: 0,
      observations: 1,
      intents: 0,
      end: f.prefix.length,
    });
    expect(await readFile(f.log)).toEqual(f.prefix);
    mustOk(await commitWork(sqlite, { ...options, maxSegmentBytes: end }, create));
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, observations: 2, intents: 0, end });
  });

  it("keeps concurrent submission attempts outside the same lease until the queue confirms", async (context) => {
    const f = await fixture(context);
    const other = { ...submission, submissionId: "concurrent" };
    let competing;
    const result = mustOk(
      await commitWork(sqlite, f.options, decision(f.basis).create, {
        async write(file, bytes, offset) {
          competing = await commitWork(sqlite, f.options, {
            ...decision(f.basis, "Second").create,
            submission: other,
          });
          return write(file, bytes, offset);
        },
        sync: (file) => file.sync(),
      }),
    );
    expect(competing).toMatchObject({ error: "writer_busy" });
    expect(
      mustOk(
        await commitWork(sqlite, f.options, {
          ...decision(await f.current(), "Second").create,
          submission: other,
        }),
      ),
    ).toEqual({ ...result, kind: "linked" });
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, aliases: 1, intents: 0 });
  });
});

describe("work intent restart and failure boundaries", () => {
  it.for(["empty", "partial", "first", "second", "all"] as const)(
    "resolves an interrupted combined fixture at %s",
    async (point, context) => {
      const f = await pendingFixture(context);
      const count = {
        empty: 0,
        partial: f.lf - 1,
        first: f.lf,
        second: f.lf + 3,
        all: f.bytes.length,
      }[point];
      const discard = count < f.lf;
      await appendFile(f.log, f.bytes.subarray(0, count));
      expect(await readWorkStore(sqlite, f.options)).toMatchObject({ error: "pending_commit" });
      expect(await commitWork(sqlite, f.options, decision(f.basis).create)).toMatchObject({
        error: "pending_commit",
      });
      const narrow = {
        ...f.options,
        maxAppendBytes: 1,
        writeLimits: { maxCommitBytes: 1, maxLineBytes: 1, maxDepth: 0 },
      };
      const recovered = mustOk(await recoverWorkStore(sqlite, narrow));
      expect(recovered.kind).toBe(discard ? "discarded" : "completed");
      expect(await readFile(f.log)).toEqual(discard ? f.prefix : f.full);
      expect(f.counts()).toMatchObject({
        intents: 0,
        works: discard ? 0 : 1,
        receipts: discard ? 0 : 1,
        observations: discard ? 1 : 3,
        position: discard ? 0 : 2,
        applied: discard ? 0 : 2,
      });
      const found = mustOk(await findWorkSubmission(sqlite, f.options, submission));
      if (discard) {
        expect(found).toEqual({ kind: "new" });
        mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
      } else {
        expect(found).toEqual({ kind: "exact", receipt: f.receipt });
        expect(recovered.works[0]).toMatchObject({
          commitSeq: 1,
          work: { state: "PLANNING", revision: 1 },
        });
      }
      expect(mustOk(await recoverWorkStore(sqlite, f.options)).kind).toBe("ready");
      expect(f.counts()).toMatchObject({ works: 1, receipts: 1, intents: 0 });
    },
  );

  it.for(["suffix", "mutation", "precondition", "extra", "base", "origin"] as const)(
    "leaves the evidence intact for a mismatched %s",
    async (fault, context) => {
      const f = await pendingFixture(context);
      await appendFile(f.log, f.bytes.subarray(0, f.lf));
      if (fault === "suffix") await appendFile(f.log, "!");
      if (fault === "extra")
        await appendFile(f.log, Buffer.concat([f.bytes.subarray(f.lf), Buffer.from("!")]));
      if (fault === "mutation")
        database(
          f.queue,
          (db) => db.exec(`UPDATE commit_intents SET mutations_json='{"receipt":null}'`),
          false,
        );
      if (fault === "precondition")
        database(
          f.queue,
          (db) => db.exec("UPDATE commit_intents SET preconditions_json='{}'"),
          false,
        );
      if (fault === "base")
        database(
          f.queue,
          (db) => db.exec("UPDATE queue_meta SET last_applied_event_position=7"),
          false,
        );
      if (fault === "origin")
        database(f.queue, (db) => db.exec(`UPDATE commit_intents SET events_json='[]'`), false);
      const evidence = await readFile(f.log);
      expect((await recoverWorkStore(sqlite, f.options)).ok).toBe(false);
      expect(f.counts()).toMatchObject({
        intents: 1,
        works: 0,
        receipts: 0,
        observations: 1,
        applied: 0,
      });
      expect(await readFile(f.log)).toEqual(evidence);
    },
  );

  it.for(["write", "sync"] as const)(
    "keeps a %s failure sticky through recovery",
    async (fault, context) => {
      const f = await fixture(context);
      const reason = fault === "write" ? "log_io_uncertain" : "log_unflushable";
      const result = await commitWork(sqlite, f.options, decision(f.basis).create, {
        async write(file, bytes, offset) {
          if (fault !== "write") return write(file, bytes, offset);
          if (offset === 0) return (await file.write(bytes, 0, 11, null)).bytesWritten;
          throw new Error("stop in write");
        },
        async sync() {
          throw new Error("stop in sync");
        },
      });
      expect(result).toEqual({ ok: false, error: reason });
      const failed = await readFile(f.log);
      expect(await recoverWorkStore(sqlite, f.options)).toEqual(result);
      expect(await readFile(f.log)).toEqual(failed);
      expect(f.counts()).toMatchObject({
        intents: 1,
        works: 0,
        receipts: 0,
        observations: 1,
        position: 0,
      });
      expect(
        database(f.queue, (db) => db.prepare("SELECT log_failure FROM commit_intents").get()),
      ).toMatchObject({ log_failure: reason });
    },
  );

  it("waits for a final queue commit even when every new projection row is visible", async (context) => {
    const f = await fixture(context);
    const { create, id } = decision(f.basis);
    const native = sqlite.DatabaseSync.prototype.prepare;
    let injected = false;
    const spy = vi.spyOn(sqlite.DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (!injected && sql.includes("DELETE FROM main.commit_intents")) {
        injected = true;
        throw new Error("injected after receipt insertion");
      }
      return native.call(this, sql);
    });
    try {
      expect((await commitWork(sqlite, f.options, create)).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(f.counts()).toMatchObject({
      intents: 1,
      works: 1,
      receipts: 0,
      position: 0,
      applied: 1,
      observations: 2,
    });
    expect(await findWorkSubmission(sqlite, f.options, submission)).toMatchObject({
      error: "pending_commit",
    });
    const log = await readFile(f.log);
    expect(mustOk(await recoverWorkStore(sqlite, f.options)).kind).toBe("completed");
    expect(await readFile(f.log)).toEqual(log);
    expect(mustOk(await findWorkSubmission(sqlite, f.options, submission))).toMatchObject({
      kind: "exact",
      receipt: { workId: id },
    });
    expect(f.counts()).toMatchObject({
      intents: 0,
      works: 1,
      receipts: 1,
      position: 1,
      applied: 1,
      observations: 2,
    });
  });

  it("rolls back a partial projection and repairs from the complete log", async (context) => {
    const f = await fixture(context);
    const native = sqlite.DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(sqlite.DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql.includes("INSERT INTO works")) throw new Error("after observations");
      return native.call(this, sql);
    });
    try {
      expect((await commitWork(sqlite, f.options, decision(f.basis).create)).ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(f.counts()).toMatchObject({ intents: 1, works: 0, receipts: 0, observations: 1 });
    expect(mustOk(await recoverWorkStore(sqlite, f.options)).kind).toBe("completed");
    expect(f.counts()).toMatchObject({ intents: 0, works: 1, receipts: 1, observations: 2 });
  });

  it.for(["behind", "missing"] as const)(
    "reconstructs a %s projection without changing the queue or log",
    async (mode, context) => {
      const f = await fixture(context);
      const old = f.projection + ".initial";
      if (mode === "behind") await copyFile(f.projection, old);
      const { create, plan, planned } = decision(f.basis);
      const receipt = mustOk(await commitWork(sqlite, f.options, create)).receipt;
      mustOk(await commitWork(sqlite, f.options, { ...plan, basis: await f.current() }));
      const expected = f.counts();
      const log = await readFile(f.log);
      await rename(f.projection, f.projection + ".saved");
      // A read-only WAL connection may leave sidecars after the last writer closed.
      const files = await readdir(dirname(f.projection));
      const extras = ["-wal", "-shm", "-journal"].filter((suffix) =>
        files.includes("projection.sqlite" + suffix),
      );
      if (extras.length) {
        expect(await recoverWorkStore(sqlite, f.options)).toMatchObject({ error: "unsafe_path" });
        for (const suffix of extras)
          await rename(f.projection + suffix, f.projection + ".saved" + suffix);
      }
      if (mode === "behind") await rename(old, f.projection);
      expect(await readWorkStore(sqlite, f.options)).toMatchObject({ error: "startup_required" });
      expect(mustOk(await recoverWorkStore(sqlite, f.options)).works).toEqual([planned.aggregate]);
      expect(f.counts()).toEqual(expected);
      expect(await readFile(f.log)).toEqual(log);
      expect(mustOk(await findWorkSubmission(sqlite, f.options, submission))).toEqual({
        kind: "exact",
        receipt,
      });
    },
  );

  it("does not overwrite divergent or unsupported stores or start work during a set operation", async (context) => {
    const f = await fixture(context);
    const { create, plan } = decision(f.basis);
    expect(
      await commitWork(sqlite, { ...f.options, setOperation: "incomplete" }, create),
    ).toMatchObject({ error: "set_operation_pending" });
    expect(await recoverWorkStore(sqlite, { ...f.options, storeSetId: "foreign" })).toMatchObject({
      error: "store_set_diverged",
    });
    mustOk(await commitWork(sqlite, f.options, create));
    const log = await readFile(f.log);
    database(f.projection, (db) => db.exec("UPDATE works SET title='changed'"), false);
    expect(await commitWork(sqlite, f.options, plan)).toMatchObject({
      error: "store_set_diverged",
    });
    expect(await recoverWorkStore(sqlite, f.options)).toMatchObject({
      error: "store_set_diverged",
    });
    database(f.projection, (db) => db.exec("PRAGMA user_version=99"), false);
    expect(await recoverWorkStore(sqlite, f.options)).toMatchObject({
      error: "unsupported_schema",
    });
    expect(await readFile(f.log)).toEqual(log);
    expect(f.counts()).toMatchObject({ works: 1, intents: 0, receipts: 1, observations: 2 });
  });
});

describe("queue-only commit boundaries", () => {
  it.for(["creation", "candidate"] as const)(
    "retrieves a confirmed conflict for a %s after its own write made the read stale",
    async (source, context) => {
      const f = await fixture(context);
      const first = decision(f.basis);
      const saved = mustOk(await commitWork(sqlite, f.options, first.create));
      const basis = await f.current();
      const commit =
        source === "creation" ? first.create.commit : decision(basis, "Repeat").create.commit;
      const update = { ...submission, evidence: "different" };
      const request = { basis, commit, expected: null, submission: update };
      const original = { ...saved, kind: "conflict" };
      let lost = false;
      class LostReply extends sqlite.DatabaseSync {
        private recording = false;
        override prepare(sql: string) {
          if (sql.includes("INSERT INTO work_submission_conflicts")) this.recording = true;
          return super.prepare(sql);
        }
        override exec(sql: string) {
          super.exec(sql);
          if (this.recording && sql === "COMMIT") {
            lost = true;
            throw new Error("lost reply after queue commit");
          }
        }
      }
      expect((await commitWork({ DatabaseSync: LostReply }, f.options, request)).ok).toBe(false);
      expect(lost).toBe(true);
      const before = f.counts();
      const log = await readFile(f.log);
      mustOk(await recoverWorkStore(sqlite, f.options));
      for (const previous of [basis, null]) {
        expect(
          mustOk(await commitWork(sqlite, f.options, { ...request, basis: previous })),
        ).toEqual(original);
        expect(
          await commitWork(sqlite, f.options, {
            ...request,
            basis: previous,
            submission: { ...update, evidence: "another" },
          }),
        ).toMatchObject({ error: "stale_work_base" });
      }
      expect(f.counts()).toEqual(before);
      expect(f.counts()).toMatchObject({ works: 1, receipts: 1, conflicts: 1, aliases: 0 });
      expect(await readFile(f.log)).toEqual(log);
    },
  );

  it.for(["before", "after"] as const)(
    "can retry an alias and a conflict %s queue COMMIT",
    async (point, context) => {
      const f = await fixture(context);
      const original = mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
      const log = await readFile(f.log);
      const alias = { ...submission, submissionId: "alias" };
      for (const input of [alias, { ...alias, workspaceId: "other" }]) {
        let stopped = false;
        class Interrupted extends sqlite.DatabaseSync {
          private changing = false;
          override prepare(sql: string) {
            if (sql.includes("INSERT INTO work_submission_")) this.changing = true;
            return super.prepare(sql);
          }
          override exec(sql: string) {
            if (this.changing && sql === "COMMIT") {
              stopped = true;
              if (point === "after") super.exec(sql);
              throw new Error("injected queue boundary");
            }
            super.exec(sql);
          }
        }
        expect((await linkWorkSubmission({ DatabaseSync: Interrupted }, f.options, input)).ok).toBe(
          false,
        );
        expect(stopped).toBe(true);
        const key = input === alias ? "aliases" : "conflicts";
        expect(f.counts()).toMatchObject({
          [key]: point === "before" ? 0 : 1,
          receipts: 1,
          works: 1,
          intents: 0,
        });
        mustOk(await recoverWorkStore(sqlite, f.options));
        const retried = mustOk(await linkWorkSubmission(sqlite, f.options, input));
        expect(retried?.receipt).toEqual(original.receipt);
        expect(f.counts()).toMatchObject({ [key]: 1, receipts: 1, works: 1, intents: 0 });
      }
      expect(await readFile(f.log)).toEqual(log);
    },
  );
});

describe("confirmed data guards", () => {
  it("rejects planning on a superseded store position even when the Work version is unchanged", async (context) => {
    const f = await fixture(context);
    const first = decision(f.basis);
    const original = mustOk(await commitWork(sqlite, f.options, first.create));
    const basis = await f.current();
    const plan = { ...first.plan, basis };
    const other = decision(basis, "Other");
    mustOk(
      await commitWork(sqlite, f.options, { basis, commit: other.create.commit, expected: null }),
    );
    const before = f.counts();
    const log = await readFile(f.log);
    expect(await commitWork(sqlite, f.options, plan)).toMatchObject({ error: "stale_work_base" });
    expect(f.counts()).toEqual(before);
    expect(await readFile(f.log)).toEqual(log);
    expect(mustOk(await commitWork(sqlite, f.options, first.create))).toEqual({
      ...original,
      kind: "replayed",
    });
  });

  it.for(["missing", "copied", "other-set", "stale"] as const)(
    "requires the writer's original read for a new Work with an invalid base (%s)",
    async (kind, context) => {
      const f = await fixture(context);
      const other = await fixture(context);
      const { create } = decision(f.basis);
      const basis = {
        missing: null,
        copied: { ...f.basis },
        "other-set": other.basis,
        stale: f.basis,
      }[kind];
      if (kind === "stale") {
        const { commit } = decision(f.basis, "Other").create;
        mustOk(await commitWork(sqlite, f.options, { basis: f.basis, commit, expected: null }));
      }
      const before = f.counts();
      expect(await commitWork(sqlite, f.options, { ...create, basis })).toMatchObject({
        error: "stale_work_base",
      });
      expect(f.counts()).toEqual(before);
    },
  );

  it("keeps a confirmed replay readable but refuses new evidence on a stale base", async (context) => {
    const f = await fixture(context);
    const first = decision(f.basis);
    const original = mustOk(await commitWork(sqlite, f.options, first.create));
    const basis = await f.current();
    const alias = { ...submission, submissionId: "another" };
    mustOk(await linkWorkSubmission(sqlite, f.options, alias));
    const before = f.counts();
    const conflict = { ...first.create, basis, submission: { ...submission, evidence: "changed" } };
    expect(await commitWork(sqlite, f.options, conflict)).toMatchObject({
      error: "stale_work_base",
    });
    expect(await commitWork(sqlite, f.options, { ...first.plan, basis })).toMatchObject({
      error: "stale_work_base",
    });
    expect(f.counts()).toEqual(before);
    expect(mustOk(await commitWork(sqlite, f.options, first.create))).toEqual({
      ...original,
      kind: "replayed",
    });
  });

  it.for(["receipt", "alias", "conflict", "rebind"] as const)(
    "stops a second work after a lost or altered %s row",
    async (point, context) => {
      const f = await fixture(context);
      mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
      if (point === "alias")
        mustOk(
          await linkWorkSubmission(sqlite, f.options, { ...submission, submissionId: "extra" }),
        );
      if (point === "conflict")
        mustOk(await linkWorkSubmission(sqlite, f.options, { ...submission, sourceId: "other" }));
      const query = {
        receipt: "DELETE FROM work_receipts",
        alias: "DELETE FROM work_submission_aliases",
        conflict: "DELETE FROM work_submission_conflicts",
        rebind: "UPDATE work_receipts SET result_slot='other-slot'",
      }[point];
      database(f.queue, (db) => db.exec(query), false);
      const original = await readFile(f.log);
      expect(await recoverWorkStore(sqlite, f.options)).toMatchObject({
        error: "store_set_diverged",
      });
      expect(await findWorkSubmission(sqlite, f.options, submission)).toMatchObject({
        error: "store_set_diverged",
      });
      expect(
        await commitWork(sqlite, f.options, decision(f.basis, "Duplicate").create),
      ).toMatchObject({
        error: "store_set_diverged",
      });
      expect(await readFile(f.log)).toEqual(original);
      expect(f.counts()).toMatchObject({ works: 1, intents: 0 });
    },
  );

  it.for(["exact", "alias", "conflict"] as const)(
    "does not apply another Work's %s submission to a confirmed creation",
    async (kind, context) => {
      const f = await fixture(context);
      const { create } = decision(f.basis);
      const second = { ...submission, submissionId: "second", pageId: "other" };
      const first = mustOk(await commitWork(sqlite, f.options, create));
      const other = mustOk(
        await commitWork(sqlite, f.options, {
          ...decision(await f.current(), "Other").create,
          submission: second,
        }),
      );
      const input = {
        exact: second,
        alias: { ...second, submissionId: "alias" },
        conflict: { ...second, evidence: "changed" },
      }[kind];
      const before = f.counts();
      const log = await readFile(f.log);
      expect(await commitWork(sqlite, f.options, { ...create, submission: input })).toMatchObject({
        error: "invalid_submission",
      });
      expect(f.counts()).toEqual(before);
      expect(await readFile(f.log)).toEqual(log);
      expect(mustOk(await findWorkSubmission(sqlite, f.options, submission))).toEqual({
        kind: "exact",
        receipt: first.receipt,
      });
      expect(mustOk(await findWorkSubmission(sqlite, f.options, second))).toEqual({
        kind: "exact",
        receipt: other.receipt,
      });
    },
  );

  it.for(["exact", "alias", "conflict"] as const)(
    "rejects a candidate from another note before using a known %s submission",
    async (kind, context) => {
      const f = await fixture(context);
      const first = mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
      const other = decision(f.basis, "Other", { kind: "markdown", documentId: "another-note" });
      const input = {
        exact: submission,
        alias: { ...submission, submissionId: "alias" },
        conflict: { ...submission, evidence: "changed" },
      }[kind];
      const log = await readFile(f.log);
      expect(
        await commitWork(sqlite, f.options, { ...other.create, submission: input }),
      ).toMatchObject({ error: "invalid_submission" });
      expect(f.counts()).toMatchObject({ works: 1, receipts: 1, aliases: 0, conflicts: 0 });
      expect(await readFile(f.log)).toEqual(log);
      expect(mustOk(await findWorkSubmission(sqlite, f.options, submission))).toEqual({
        kind: "exact",
        receipt: first.receipt,
      });
    },
  );

  it("rejects a new creation using a confirmed work ID before aliasing a known page", async (context) => {
    const f = await fixture(context);
    const original = mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
    const deps = testDeps("Collision");
    const { create } = decision(f.basis, "Collision", undefined, {
      ...deps,
      ids: { next: (kind) => (kind === "work" ? original.workId : deps.ids.next(kind)) },
    });
    expect(create.commit.id).not.toBe(original.commitId);
    const alias = { ...submission, submissionId: "alias" };
    expect(await commitWork(sqlite, f.options, { ...create, submission: alias })).toMatchObject({
      error: "stale_work_base",
    });
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, aliases: 0 });
  });

  it("allows a confirmed creation to link another row only on its own page", async (context) => {
    const f = await fixture(context);
    const { create } = decision(f.basis);
    const original = mustOk(await commitWork(sqlite, f.options, create));
    const alias = { ...submission, submissionId: "alias" };
    const linked = mustOk(
      await commitWork(sqlite, f.options, {
        ...create,
        basis: await f.current(),
        submission: alias,
      }),
    );
    expect(linked).toEqual({ ...original, kind: "linked" });
    expect(mustOk(await commitWork(sqlite, f.options, { ...create, submission: alias }))).toEqual({
      ...original,
      kind: "replayed",
    });
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, aliases: 1 });
  });

  it("rejects a non-note creation before linking another row on a known page", async (context) => {
    const f = await fixture(context);
    mustOk(await commitWork(sqlite, f.options, decision(f.basis).create));
    const alias = { ...submission, submissionId: "alias" };
    const cli = decision(f.basis, "Cli", { kind: "cli" }).create;
    expect(await commitWork(sqlite, f.options, { ...cli, submission: alias })).toMatchObject({
      error: "invalid_submission",
    });
    expect(f.counts()).toMatchObject({ works: 1, aliases: 0, conflicts: 0 });
  });

  it("recovers the receipt from the creation alone after losing the original response", async (context) => {
    const f = await fixture(context);
    const { create, plan } = decision(f.basis);
    const first = mustOk(await commitWork(sqlite, f.options, create));
    mustOk(await commitWork(sqlite, f.options, { ...plan, basis: await f.current() }));
    mustOk(await recoverWorkStore(sqlite, f.options));
    const retry = { basis: null, commit: create.commit, expected: null };
    expect(mustOk(await commitWork(sqlite, f.options, retry))).toEqual({
      ...first,
      kind: "replayed",
    });
    expect(mustOk(await commitWork(sqlite, f.options, plan)).receipt).toBeNull();
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, aliases: 0, conflicts: 0 });
  });

  it("looks up the confirmed ID before enforcing smaller limits on new commits", async (context) => {
    const f = await fixture(context);
    const { create, plan } = decision(f.basis);
    const original = mustOk(await commitWork(sqlite, f.options, create));
    const smaller = {
      ...f.options,
      maxAppendBytes: 1,
      writeLimits: { maxLineBytes: 1, maxCommitBytes: 1, maxDepth: 0 },
    };
    expect(mustOk(await commitWork(sqlite, smaller, create))).toEqual({
      ...original,
      kind: "replayed",
    });
    expect((await commitWork(sqlite, smaller, { ...plan, basis: await f.current() })).ok).toBe(
      false,
    );
    const planned = mustOk(
      await commitWork(sqlite, f.options, { ...plan, basis: await f.current() }),
    );
    expect(mustOk(await commitWork(sqlite, smaller, plan))).toEqual({
      ...planned,
      kind: "replayed",
    });
    expect(f.counts()).toMatchObject({ works: 1, receipts: 1, intents: 0, observations: 3 });
  });
});
