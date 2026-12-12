import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type Result,
} from "../../src/workflow/domain/index.js";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import type { EventLogAnchor } from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit } from "../../src/workflow/storage/event-log.js";
import {
  applyInitializationProjection,
  beginInitialization,
  configureInitializationDb,
  confirmInitialization,
  initializeProjectionSchema,
  markInitializationLogFailure,
  readInitializationProjection,
  readInitializationQueue,
  type InitialStoreIntent,
} from "../../src/workflow/storage/store-init-sqlite.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";

const sqlite = await import("node:sqlite");
const maxBytes = 4096;

function value<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error("invalid test fixture");
}

function initial(storeSetId = "first-store-set"): InitialStoreIntent {
  const projectId = value(parseProjectId("prj_sqliteInit"));
  const eventId = value(parseEntityId("event", "evt_sqliteInit"));
  const commitId = value(parseEntityId("commit", "cmt_sqliteInit"));
  const occurredAt = value(parseUtcInstant("2026-12-12T00:00:00.000Z"));
  const { bytes } = value(
    prepareEventCommit(
      [
        {
          type: "store_set_initialized",
          schemaVersion: 1,
          id: eventId,
          occurredAt,
          projectId,
          actorSource: "adde_self",
          correlationId: "first-sqlite-intent",
          commit: { id: commitId, index: 1, count: 1 },
          payload: { storeSetId },
        },
      ],
      projectId,
    ),
  );
  return { projectId, eventId, commitId, occurredAt, storeSetId, bytes };
}

function anchorOf(intent: InitialStoreIntent): EventLogAnchor {
  return {
    end: intent.bytes.length,
    lastCommitId: intent.commitId,
    sha256: createHash("sha256").update(intent.bytes).digest("hex"),
    identity: "fixture-file-identity",
  };
}

function withDb(path: string, run: (db: DatabaseSync) => void, readOnly = false) {
  const db = openWorkflowDatabase(sqlite, path, readOnly ? { readOnly } : undefined);
  try {
    run(db);
  } finally {
    db.close();
  }
}

function injectStatementFailure(db: DatabaseSync, sqlPrefix: string) {
  const prepare = db.prepare.bind(db);
  return vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.startsWith(sqlPrefix)) throw new Error("fixture failure before this SQL runs");
    return prepare(sql);
  });
}

describe("first workflow store-set SQLite persistence", () => {
  it("reopens exact pending bytes, independently folds projection, and confirms queue once", ({
    onTestFinished,
  }) => {
    const root = openTestDirectory(onTestFinished);
    const queue = join(root, "queue.sqlite");
    const projection = join(root, "projection.sqlite");
    const intent = initial();
    const anchor = anchorOf(intent);

    expect(() => withDb(queue, () => {}, true)).toThrow();
    expect(existsSync(queue)).toBe(false);

    withDb(queue, (db) => {
      expect(readInitializationQueue(db, maxBytes)).toEqual({ kind: "empty" });
      configureInitializationDb(db, "queue");
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 2 });
      if (process.platform === "darwin") {
        expect(db.prepare("PRAGMA fullfsync").get()).toMatchObject({ fullfsync: 1 });
        expect(db.prepare("PRAGMA checkpoint_fullfsync").get()).toMatchObject({
          checkpoint_fullfsync: 1,
        });
      }
      beginInitialization(db, intent);
      expect(() => beginInitialization(db, intent)).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
    });

    withDb(
      queue,
      (db) => {
        const state = readInitializationQueue(db, maxBytes);
        expect(state).toEqual({
          kind: "pending",
          failure: null,
          intent: { ...intent, bytes: new Uint8Array(intent.bytes) },
        });
        expect(() => readInitializationQueue(db, intent.bytes.length - 1)).toThrowError(
          expect.objectContaining({ code: "invalid_initialization_state" }),
        );
      },
      true,
    );

    withDb(projection, (db) => {
      configureInitializationDb(db, "projection");
      expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 1 });
      initializeProjectionSchema(db);
      expect(readInitializationProjection(db)).toEqual({ kind: "empty" });
      applyInitializationProjection(db, intent, anchor);
      initializeProjectionSchema(db);
      applyInitializationProjection(db, intent, anchor);
      const other = initial("different-store-set");
      expect(() => applyInitializationProjection(db, other, anchorOf(other))).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
    });

    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      expect(db.prepare("SELECT last_append_end FROM queue_meta").get()).toMatchObject({
        last_append_end: 0,
      });
      const changedBytes = {
        ...intent,
        bytes: Buffer.concat([Buffer.from(" "), intent.bytes]),
      };
      expect(() => confirmInitialization(db, changedBytes, anchorOf(changedBytes))).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
      confirmInitialization(db, intent, anchor);
      expect(() => confirmInitialization(db, intent, anchor)).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
      expect(db.prepare("SELECT count(*) AS count FROM commit_intents").get()).toMatchObject({
        count: 0,
      });
      db.prepare("UPDATE queue_meta SET last_append_end = ?").run(9007199254740993n);
      expect(() => readInitializationQueue(db, maxBytes)).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
      db.prepare("UPDATE queue_meta SET last_append_end = ?").run(anchor.end);
    });

    withDb(
      queue,
      (db) => {
        expect(readInitializationQueue(db, maxBytes)).toEqual({
          kind: "applied",
          projectId: intent.projectId,
          storeSetId: intent.storeSetId,
          eventId: intent.eventId,
          anchor,
        });
      },
      true,
    );
    withDb(
      projection,
      (db) => {
        expect(readInitializationProjection(db)).toEqual({
          kind: "applied",
          projectId: intent.projectId,
          storeSetId: intent.storeSetId,
          eventId: intent.eventId,
          commitId: intent.commitId,
          position: 0,
        });
      },
      true,
    );
  });

  it("reads a consistent intent snapshot while another connection confirms it", ({
    onTestFinished,
  }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    const intent = initial();
    const anchor = anchorOf(intent);
    withDb(queue, (writer) => {
      configureInitializationDb(writer, "queue");
      beginInitialization(writer, intent);
      withDb(
        queue,
        (reader) => {
          const prepare = reader.prepare.bind(reader);
          let confirmed = false;
          const interleave = vi.spyOn(reader, "prepare").mockImplementation((sql) => {
            if (!confirmed && sql.includes("FROM commit_intents LIMIT 2")) {
              confirmInitialization(writer, intent, anchor);
              confirmed = true;
            }
            return prepare(sql);
          });
          try {
            expect(readInitializationQueue(reader, maxBytes)).toEqual({
              kind: "pending",
              intent: { ...intent, bytes: new Uint8Array(intent.bytes) },
              failure: null,
            });
            expect(confirmed).toBe(true);
          } finally {
            interleave.mockRestore();
          }
          expect(readInitializationQueue(reader, maxBytes)).toMatchObject({
            kind: "applied",
            anchor,
          });
        },
        true,
      );
    });
  });

  it("rolls back the initial schema and queue metadata when inserting the intent fails", ({
    onTestFinished,
  }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      const failure = injectStatementFailure(db, "INSERT INTO commit_intents");
      try {
        expect(() => beginInitialization(db, initial())).toThrowError(
          expect.objectContaining({ code: "invalid_initialization_state" }),
        );
      } finally {
        failure.mockRestore();
      }
    });
    withDb(queue, (db) => {
      expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 0 });
      expect(readInitializationQueue(db, maxBytes)).toEqual({ kind: "empty" });
      configureInitializationDb(db, "queue");
      beginInitialization(db, initial());
      expect(readInitializationQueue(db, maxBytes).kind).toBe("pending");
    });
  });

  it("keeps confirmation atomic when deleting the old intent fails", ({ onTestFinished }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    const intent = initial();
    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      beginInitialization(db, intent);
      const failure = injectStatementFailure(db, "DELETE FROM commit_intents");
      try {
        expect(() => confirmInitialization(db, intent, anchorOf(intent))).toThrowError(
          expect.objectContaining({ code: "invalid_initialization_state" }),
        );
      } finally {
        failure.mockRestore();
      }
    });
    withDb(
      queue,
      (db) => {
        expect(readInitializationQueue(db, maxBytes)).toEqual({
          kind: "pending",
          intent: { ...intent, bytes: new Uint8Array(intent.bytes) },
          failure: null,
        });
        expect(db.prepare("SELECT last_append_end FROM queue_meta").get()).toMatchObject({
          last_append_end: 0,
        });
      },
      true,
    );
  });

  it("persists the first log hold with exact original intent and no confirmed offset", ({
    onTestFinished,
  }) => {
    const queue = join(openTestDirectory(onTestFinished), "queue.sqlite");
    const intent = initial();
    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      beginInitialization(db, intent);
      markInitializationLogFailure(db, intent, "log_io_uncertain");
    });
    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      markInitializationLogFailure(db, intent, "log_unflushable");
      expect(readInitializationQueue(db, maxBytes)).toEqual({
        kind: "pending",
        intent: { ...intent, bytes: new Uint8Array(intent.bytes) },
        failure: "log_io_uncertain",
      });
      expect(() => confirmInitialization(db, intent, anchorOf(intent))).toThrowError(
        expect.objectContaining({ code: "invalid_initialization_state" }),
      );
      expect(db.prepare("SELECT last_append_end FROM queue_meta").get()).toMatchObject({
        last_append_end: 0,
      });
    });
  });

  it("accepts a known empty v1 queue and refuses unsupported databases before enabling WAL", ({
    onTestFinished,
  }) => {
    const root = openTestDirectory(onTestFinished);
    const queue = join(root, "queue.sqlite");
    const unrelated = join(root, "unrelated.sqlite");
    withDb(queue, (db) => {
      configureInitializationDb(db, "queue");
      beginInitialization(db, initial());
      db.exec("DELETE FROM commit_intents");
      db.exec("DELETE FROM queue_meta");
      expect(readInitializationQueue(db, maxBytes)).toEqual({ kind: "empty" });
      beginInitialization(db, initial());
      expect(() => readInitializationProjection(db)).toThrowError(
        expect.objectContaining({ code: "unsupported_schema" }),
      );
    });
    withDb(unrelated, (db) => {
      db.exec("CREATE TABLE fixture (value TEXT)");
      db.prepare("INSERT INTO fixture (value) VALUES (?)").run("preserved");
      expect(() => configureInitializationDb(db, "queue")).toThrowError(
        expect.objectContaining({ code: "unsupported_schema" }),
      );
      db.exec("PRAGMA user_version = 2");
      expect(() => configureInitializationDb(db, "projection")).toThrowError(
        expect.objectContaining({ code: "unsupported_schema" }),
      );
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" });
      expect(db.prepare("SELECT value FROM fixture").get()).toMatchObject({ value: "preserved" });
    });
  });
});
