import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi, type TestContext } from "vitest";
import {
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type Result,
} from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  withEventLogWriter,
  type EventLogFileIo,
} from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit } from "../../src/workflow/storage/event-log.js";
import {
  applyInitializationProjection,
  beginInitialization,
  configureInitializationDb,
  initializeProjectionSchema,
  readInitializationProjection,
  readInitializationQueue,
  type InitialStoreIntent,
} from "../../src/workflow/storage/store-init-sqlite.js";
import {
  initializeStoreSet,
  resumeStoreSetInitialization,
  type StoreInitializationOptions,
} from "../../src/workflow/storage/store-initialization.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";

const sqlite = await import("node:sqlite");

function value<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`unexpected result ${JSON.stringify(result.error)}`);
}

async function fixture(context: TestContext) {
  const root = await realpath(openTestDirectory(context.onTestFinished));
  const configRoot = join(root, "config");
  const vaultRoot = join(root, "vault");
  const projectSlug = "demo";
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
  const options: StoreInitializationOptions = {
    configRoot,
    vaultRoot,
    projectSlug,
    projectId: value(parseProjectId("prj_initialStore")),
    maxAppendBytes: 4_096,
    maxSegmentBytes: 32_768,
    writeLimits: { maxLineBytes: 4_096, maxCommitBytes: 4_096, maxDepth: 16 },
  };
  const storeSetId = "fixture-store-한글";
  const event = {
    type: "store_set_initialized",
    schemaVersion: 1,
    id: value(parseEntityId("event", "evt_original")),
    occurredAt: value(parseUtcInstant("2026-12-12T00:00:00.000Z")),
    projectId: options.projectId,
    actorSource: "adde_self",
    correlationId: "first-store-initialization",
    commit: { id: value(parseEntityId("commit", "cmt_original")), index: 1, count: 1 },
    payload: { storeSetId },
  };
  const prepared = value(prepareEventCommit([event], options.projectId, options.writeLimits));
  const intent: InitialStoreIntent = {
    projectId: options.projectId,
    storeSetId,
    eventId: event.id,
    commitId: event.commit.id,
    occurredAt: event.occurredAt,
    bytes: new Uint8Array(prepared.bytes),
  };
  return {
    event,
    options,
    intent,
    bytes: prepared.bytes,
    queue: join(runtime, "queue.sqlite"),
    projection: join(runtime, "projection.sqlite"),
    log,
  };
}

function useDatabase<T>(path: string, readOnly: boolean, run: (db: DatabaseSync) => T): T {
  const db = openWorkflowDatabase(sqlite, path, { readOnly });
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function persistPending(path: string, intent: InitialStoreIntent): void {
  useDatabase(path, false, (db) => {
    configureInitializationDb(db, "queue");
    beginInitialization(db, intent);
  });
}

function pendingState(path: string) {
  return useDatabase(path, true, (db) => readInitializationQueue(db, 32_768));
}

const nativeWrite: EventLogFileIo["write"] = async (file, bytes, offset) =>
  (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;

function noFileChanges() {
  return {
    write: vi.fn(async () => {
      throw new Error("unexpected write");
    }),
    sync: vi.fn(async () => {
      throw new Error("unexpected sync");
    }),
    syncDirectory: vi.fn(async () => {
      throw new Error("unexpected directory sync");
    }),
  };
}

describe.skipIf(process.platform !== "darwin")("local workflow store initialization", () => {
  it("persists intent and empty projection before the log, then confirms the exact result once", async (context) => {
    const { event, options, intent, bytes, queue, projection, log } = await fixture(context);
    const order: string[] = [];
    const io: EventLogFileIo = {
      async write(file, chunk, offset) {
        order.push("write");
        expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
        expect(useDatabase(projection, true, readInitializationProjection)).toEqual({
          kind: "empty",
        });
        return nativeWrite(file, chunk, offset);
      },
      async sync(file) {
        order.push("file sync");
        await file.sync();
      },
      async syncDirectory(dir) {
        order.push("directory sync");
        expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
        expect(useDatabase(projection, true, readInitializationProjection)).toEqual({
          kind: "empty",
        });
        await dir.sync();
      },
    };
    const initialized = value(await initializeStoreSet(sqlite, options, event, io));
    expect(initialized).toMatchObject({
      kind: "initialized",
      eventId: intent.eventId,
      storeSetId: intent.storeSetId,
      occurredAt: intent.occurredAt,
      anchor: { lastCommitId: intent.commitId, end: bytes.length },
    });
    expect(order).toEqual(["write", "file sync", "directory sync"]);
    expect(pendingState(queue)).toMatchObject({ kind: "applied", eventId: intent.eventId });
    expect(useDatabase(projection, true, readInitializationProjection)).toMatchObject({
      kind: "applied",
      commitId: intent.commitId,
      eventId: intent.eventId,
    });
    expect((await stat(queue)).mode & 0o777).toBe(0o600);
    expect((await stat(projection)).mode & 0o777).toBe(0o600);
    expect(await readFile(log)).toEqual(bytes);
    expect(await initializeStoreSet(sqlite, options, event)).toEqual({
      ok: false,
      error: "already_exists",
    });
    const unused = noFileChanges();
    expect(value(await resumeStoreSetInitialization(sqlite, options, unused))).toEqual({
      ...initialized,
      kind: "already_initialized",
    });
    expect(unused.write).not.toHaveBeenCalled();
    expect(unused.sync).not.toHaveBeenCalled();
    expect(unused.syncDirectory).not.toHaveBeenCalled();
  });

  it("reopens a cut UTF-8 first line and retains the original bytes, ID and time under lower new-write caps", async (context) => {
    const { options, intent, bytes, queue, projection, log } = await fixture(context);
    persistPending(queue, intent);
    const cut = bytes.indexOf(Buffer.from("한")) + 1;
    expect(cut).toBeGreaterThan(1);
    expect(bytes.subarray(0, cut).includes(0x0a)).toBe(false);
    await writeFile(log, bytes.subarray(0, cut));
    expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
    const tightened = {
      ...options,
      maxAppendBytes: 64,
      writeLimits: { maxLineBytes: 64, maxCommitBytes: 64, maxDepth: 2 },
    };
    const resumed = value(await resumeStoreSetInitialization(sqlite, tightened));
    expect(resumed).toMatchObject({
      kind: "initialized",
      eventId: intent.eventId,
      occurredAt: intent.occurredAt,
      anchor: { lastCommitId: intent.commitId, end: bytes.length },
    });
    expect(await readFile(log)).toEqual(bytes);
    expect(pendingState(queue)).toMatchObject({ kind: "applied", eventId: intent.eventId });
    expect(useDatabase(projection, true, readInitializationProjection)).toMatchObject({
      kind: "applied",
      commitId: intent.commitId,
    });
  });

  it("preserves a pending queue on fresh init and resumes it when the log is absent", async (context) => {
    const { event, options, intent, bytes, queue, projection, log } = await fixture(context);
    persistPending(queue, intent);
    expect(await initializeStoreSet(sqlite, options, event)).toEqual({
      ok: false,
      error: "already_exists",
    });
    expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
    await expect(access(projection)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    expect(value(await resumeStoreSetInitialization(sqlite, options))).toMatchObject({
      kind: "initialized",
      eventId: intent.eventId,
    });
    expect(await readFile(log)).toEqual(bytes);
  });

  it("reflushes an already complete pending log and confirms an already applied projection", async (context) => {
    const { options, intent, bytes, queue, projection, log } = await fixture(context);
    persistPending(queue, intent);
    const anchor = value(
      value(
        await withEventLogWriter({ ...options, storeSetId: intent.storeSetId }, (writer) =>
          writer.appendPrepared(bytes, null),
        ),
      ),
    );
    useDatabase(projection, false, (db) => {
      configureInitializationDb(db, "projection");
      initializeProjectionSchema(db);
      applyInitializationProjection(db, intent, anchor);
    });
    const io = {
      write: noFileChanges().write,
      sync: vi.fn<EventLogFileIo["sync"]>((file) => file.sync()),
      syncDirectory: vi.fn<NonNullable<EventLogFileIo["syncDirectory"]>>((file) => file.sync()),
    };
    expect(value(await resumeStoreSetInitialization(sqlite, options, io))).toMatchObject({
      kind: "initialized",
      anchor,
    });
    expect(io.write).not.toHaveBeenCalled();
    expect(io.sync).toHaveBeenCalledOnce();
    expect(io.syncDirectory).toHaveBeenCalledOnce();
    expect(await readFile(log)).toEqual(bytes);
    expect(pendingState(queue)).toMatchObject({ kind: "applied", anchor });
  });

  it("refuses a diverging pending prefix before projection creation or a queue update", async (context) => {
    const { options, intent, queue, projection, log } = await fixture(context);
    persistPending(queue, intent);
    const diverged = Buffer.from("mismatching prefix");
    await writeFile(log, diverged);
    expect(await resumeStoreSetInitialization(sqlite, options)).toEqual({
      ok: false,
      error: "store_set_diverged",
    });
    expect(await readFile(log)).toEqual(diverged);
    expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
    await expect(access(projection)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("distinguishes absent state from a named empty log without a queue", async (context) => {
    const { event, options, queue, projection, log } = await fixture(context);
    expect(value(await resumeStoreSetInitialization(sqlite, options))).toEqual({ kind: "absent" });
    await writeFile(log, Buffer.alloc(0));
    expect(await resumeStoreSetInitialization(sqlite, options)).toEqual({
      ok: false,
      error: "store_set_diverged",
    });
    expect(await initializeStoreSet(sqlite, options, event)).toEqual({
      ok: false,
      error: "already_exists",
    });
    for (const path of [queue, projection]) {
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFile(log)).toEqual(Buffer.alloc(0));
  });

  it("validates the prepared init before opening the database", async (context) => {
    const { event, options, queue, projection, log } = await fixture(context);
    const bounded = { ...options, maxAppendBytes: 24 };
    expect(await initializeStoreSet(sqlite, bounded, event)).toEqual({
      ok: false,
      error: "append_limit",
    });
    for (const path of [queue, projection, log, join(dirname(queue), "writer.lock")]) {
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("refuses an unsupported projection before a fresh queue can be created", async (context) => {
    const { event, options, queue, projection, log } = await fixture(context);
    useDatabase(projection, false, (db) => {
      db.exec("PRAGMA user_version = 100");
    });
    expect(await initializeStoreSet(sqlite, options, event)).toEqual({
      ok: false,
      error: "unsupported_schema",
    });
    expect(useDatabase(projection, true, (db) => db.prepare("PRAGMA user_version").get())).toEqual({
      user_version: 100,
    });
    await expect(access(queue)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves an existing foreign projection and a matching pending-log prefix", async (context) => {
    const { event, options, intent, bytes, queue, projection, log } = await fixture(context);
    const storeSetId = "foreign-projection";
    const foreignEvent = { ...event, payload: { storeSetId } };
    const foreignBytes = value(prepareEventCommit([foreignEvent], options.projectId)).bytes;
    persistPending(queue, intent);
    const prefix = bytes.subarray(0, 12);
    await writeFile(log, prefix);
    useDatabase(projection, false, (db) => {
      configureInitializationDb(db, "projection");
      initializeProjectionSchema(db);
      applyInitializationProjection(
        db,
        { ...intent, storeSetId, bytes: foreignBytes },
        {
          end: foreignBytes.length,
          lastCommitId: intent.commitId,
          sha256: createHash("sha256").update(foreignBytes).digest("hex"),
          identity: "foreign-projection-fixture",
        },
      );
    });
    expect(await resumeStoreSetInitialization(sqlite, options)).toEqual({
      ok: false,
      error: "store_set_diverged",
    });
    expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: null });
    expect(await readFile(log)).toEqual(prefix);
    expect(useDatabase(projection, true, readInitializationProjection)).toMatchObject({
      kind: "applied",
      storeSetId,
    });
  });

  it("preserves a confirmed queue and log if the first projection is missing", async (context) => {
    const { event, options, bytes, queue, projection, log } = await fixture(context);
    value(await initializeStoreSet(sqlite, options, event));
    const confirmed = pendingState(queue);
    await rename(projection, projection + ".saved");
    expect(await resumeStoreSetInitialization(sqlite, options)).toEqual({
      ok: false,
      error: "store_set_diverged",
    });
    expect(pendingState(queue)).toEqual(confirmed);
    expect(await readFile(log)).toEqual(bytes);
    await expect(access(projection)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.for(["-wal", "-shm", "-journal"])(
    "refuses an orphan SQLite sidecar %s",
    async (suffix, context) => {
      const { event, options, queue, projection, log } = await fixture(context);
      await writeFile(queue + suffix, "orphan");
      expect(await initializeStoreSet(sqlite, options, event)).toEqual({
        ok: false,
        error: "unsafe_path",
      });
      expect(await resumeStoreSetInitialization(sqlite, options)).toEqual({
        ok: false,
        error: "unsafe_path",
      });
      expect(await readFile(queue + suffix, "utf8")).toBe("orphan");
      for (const path of [queue, projection, log]) {
        await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  it("refuses a symlink at a SQLite main name", async (context) => {
    const { event, options, queue, log } = await fixture(context);
    const target = join(dirname(queue), "untouched");
    await writeFile(target, "untouched");
    await symlink(target, queue);
    expect(await initializeStoreSet(sqlite, options, event)).toEqual({
      ok: false,
      error: "unsafe_path",
    });
    expect(await readFile(target, "utf8")).toBe("untouched");
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.for(["write", "file sync", "directory sync"] as const)(
    "keeps a reported %s failure sticky across reopen without applying the first result",
    async (failure, context) => {
      const { event, options, intent, bytes, queue, projection, log } = await fixture(context);
      const io: EventLogFileIo = {
        async write(file, chunk, offset) {
          if (failure !== "write") return nativeWrite(file, chunk, offset);
          if (offset > 0) throw new Error("injected write failure");
          return (await file.write(chunk, 0, 7, null)).bytesWritten;
        },
        async sync(file) {
          if (failure === "file sync") throw new Error("injected file sync failure");
          await file.sync();
        },
        async syncDirectory(file) {
          if (failure === "directory sync") throw new Error("injected directory sync failure");
          await file.sync();
        },
      };
      const reason = failure === "write" ? "log_io_uncertain" : "log_unflushable";
      expect(await initializeStoreSet(sqlite, options, event, io)).toEqual({
        ok: false,
        error: reason,
      });
      expect(pendingState(queue)).toEqual({ kind: "pending", intent, failure: reason });
      expect(
        useDatabase(queue, true, (db) =>
          db.prepare("SELECT last_append_end FROM queue_meta").get(),
        ),
      ).toEqual({
        last_append_end: 0,
      });
      expect(useDatabase(projection, true, readInitializationProjection)).toEqual({
        kind: "empty",
      });
      const unused = noFileChanges();
      expect(await resumeStoreSetInitialization(sqlite, options, unused)).toEqual({
        ok: false,
        error: reason,
      });
      expect(unused.write).not.toHaveBeenCalled();
      expect(unused.sync).not.toHaveBeenCalled();
      expect(unused.syncDirectory).not.toHaveBeenCalled();
      expect(await readFile(log)).toEqual(failure === "write" ? bytes.subarray(0, 7) : bytes);
    },
  );
});
