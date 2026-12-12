import { createHash } from "node:crypto";
import {
  access,
  appendFile,
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { parseProjectId, type ProjectId, type Result } from "../../src/workflow/domain/index.js";
import {
  withEventLogWriter,
  type EventLogAnchor,
  type EventLogFileIo,
  type EventLogWriter,
  type EventLogWriterOptions,
} from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit, scanEventLog } from "../../src/workflow/storage/event-log.js";
import { openTestDirectory } from "../helpers/owned-test-directory.js";

function value<T, E>(result: Result<T, E>): T {
  if (result.ok) return result.value;
  throw new Error(`unexpected result ${JSON.stringify(result.error)}`);
}

const projectId = value(parseProjectId("prj_logtest"));
const storeSetId = "fixture-store-set";
const limits = { maxLineBytes: 4096, maxCommitBytes: 4096, maxDepth: 16 };

function eventEnvelope(sequence: number, project: ProjectId) {
  return {
    schemaVersion: 1,
    id: `evt_test${sequence}`,
    occurredAt: "2026-12-12T00:00:00.000Z",
    projectId: project,
    correlationId: `correlation-${sequence}`,
    actorSource: "adde_self",
    commit: { id: `cmt_test${sequence}`, index: 1, count: 1 },
  };
}

function initial(set = storeSetId, project = projectId) {
  const event = {
    ...eventEnvelope(1, project),
    type: "store_set_initialized",
    payload: { storeSetId: set },
  };
  return value(prepareEventCommit([event], project, limits));
}

function workEvent(sequence = 2, project = projectId) {
  const envelope = eventEnvelope(sequence, project);
  const workId = `wrk_test${sequence}`;
  return {
    ...envelope,
    type: "work_created",
    workId,
    payload: {
      projectId: project,
      workId,
      correlationId: envelope.correlationId,
      title: "회의 준비",
      objective: "초안 검토",
      completionPolicyVersion: 1,
      source: { kind: "cli" },
    },
  };
}

function work(sequence = 2, project = projectId) {
  return value(prepareEventCommit([workEvent(sequence, project)], project, limits));
}

function workAndPlan() {
  const creation = workEvent();
  const planning = {
    ...eventEnvelope(3, projectId),
    type: "work_planning_started",
    workId: creation.workId,
    payload: {},
    commit: { ...creation.commit, index: 2, count: 2 },
  };
  return value(
    prepareEventCommit(
      [{ ...creation, commit: { ...creation.commit, count: 2 } }, planning],
      projectId,
      limits,
    ),
  );
}

async function fixture(context: TestContext) {
  const root = await realpath(openTestDirectory(context.onTestFinished));
  const configRoot = join(root, "config");
  const vaultRoot = join(root, "vault");
  const projectSlug = "demo";
  const lock = join(configRoot, "projects", projectSlug, "runtime", "workflow", "writer.lock");
  const log = join(
    vaultRoot,
    "adde",
    "projects",
    projectSlug,
    "workflow",
    "events",
    "events-0001.jsonl",
  );
  await mkdir(dirname(lock), { recursive: true });
  await mkdir(dirname(log), { recursive: true });
  const options: EventLogWriterOptions = {
    configRoot,
    vaultRoot,
    projectSlug,
    projectId,
    storeSetId,
    maxAppendBytes: 4096,
    maxSegmentBytes: 32_768,
  };
  return { options, lock, log };
}

async function writeAndSync(
  options: EventLogWriterOptions,
  bytes: Buffer,
  base: EventLogAnchor | null,
  io?: EventLogFileIo,
) {
  return value(
    await withEventLogWriter(options, (writer) => writer.appendPrepared(bytes, base), io),
  );
}

const nativeWrite: EventLogFileIo["write"] = async (file, bytes, offset) =>
  (await file.write(bytes, offset, bytes.length - offset, null)).bytesWritten;

function signal() {
  let send = () => {};
  const event = new Promise<void>((resolve) => {
    send = resolve;
  });
  return { event, send };
}

describe.skipIf(process.platform !== "darwin")("event log file writer", () => {
  it("writes exact prepared bytes and reopens the anchored log under a fresh holder", async (context) => {
    const { options, log } = await fixture(context);
    const first = initial();
    const firstAnchor = value(await writeAndSync(options, first.bytes, null));
    expect(firstAnchor).toMatchObject({ end: first.bytes.length, lastCommitId: first.id });
    expect(await readFile(log)).toEqual(first.bytes);

    const next = work();
    const anchor = value(await writeAndSync(options, next.bytes, firstAnchor));
    const actual = await readFile(log);
    expect(actual).toEqual(Buffer.concat([first.bytes, next.bytes]));
    expect(scanEventLog(actual, projectId).commits.map(({ id }) => id)).toEqual([
      first.id,
      next.id,
    ]);
    expect(anchor).toEqual({
      end: actual.length,
      lastCommitId: next.id,
      sha256: createHash("sha256").update(actual).digest("hex"),
      identity: firstAnchor.identity,
    });
  });

  it("refuses a second holder and releases the same lock for the next scope", async (context) => {
    const { options, lock } = await fixture(context);
    expect(
      await withEventLogWriter(options, async () => {
        expect(await withEventLogWriter(options, () => 7)).toEqual({
          ok: false,
          error: "writer_busy",
        });
        return 42;
      }),
    ).toEqual({ ok: true, value: 42 });
    await access(lock);
    expect(await withEventLogWriter(options, () => 7)).toEqual({ ok: true, value: 7 });
  });

  it("rejects wrong first records, a mismatched store, an unproven base, and duplicate commit IDs", async (context) => {
    const { options, log } = await fixture(context);
    expect(await writeAndSync(options, work().bytes, null)).toEqual({
      ok: false,
      error: "store_set_mismatch",
    });
    expect(await writeAndSync(options, initial("other-store").bytes, null)).toEqual({
      ok: false,
      error: "store_set_mismatch",
    });
    const otherProject = value(parseProjectId("prj_other"));
    expect(await writeAndSync(options, initial(storeSetId, otherProject).bytes, null)).toEqual({
      ok: false,
      error: "invalid_commit",
    });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });

    const first = value(await writeAndSync(options, initial().bytes, null));
    expect(
      await writeAndSync({ ...options, storeSetId: "other-store" }, work().bytes, first),
    ).toEqual({ ok: false, error: "store_set_mismatch" });
    expect(await writeAndSync(options, work().bytes, { ...first, sha256: "invalid" })).toEqual({
      ok: false,
      error: "base_mismatch",
    });
    expect(await readFile(log)).toEqual(initial().bytes);
    const next = value(await writeAndSync(options, work().bytes, first));
    expect(await writeAndSync(options, work().bytes, next)).toEqual({
      ok: false,
      error: "invalid_commit",
    });
    expect(await readFile(log)).toEqual(Buffer.concat([initial().bytes, work().bytes]));
  });

  it("leaves an identical-byte log replacement untouched", async (context) => {
    const { options, log } = await fixture(context);
    const bytes = initial().bytes;
    const first = value(await writeAndSync(options, bytes, null));
    await rename(log, `${log}.saved`);
    await writeFile(log, bytes);
    expect(await writeAndSync(options, work().bytes, first)).toEqual({
      ok: false,
      error: "base_mismatch",
    });
    expect(await readFile(log)).toEqual(bytes);
    expect(await readFile(`${log}.saved`)).toEqual(bytes);
  });

  it.for(["absent", "empty", "a cut UTF-8 fragment", "complete"] as const)(
    "completes a first initialization when the segment is %s",
    async (existing, context) => {
      const { options, log } = await fixture(context);
      const storeSetId = "fixture-한글";
      const first = initial(storeSetId).bytes;
      const cut = first.indexOf(Buffer.from("한")) + 1;
      expect(cut).toBeGreaterThan(1);
      expect(first.subarray(0, cut).includes(0x0a)).toBe(false);
      const end =
        existing === "complete" ? first.length : existing === "a cut UTF-8 fragment" ? cut : 0;
      const prefix = first.subarray(0, end);
      if (existing !== "absent") await writeFile(log, prefix);

      const operations: string[] = [];
      const io: EventLogFileIo = {
        async write(file, bytes, offset) {
          operations.push("write");
          expect(bytes.subarray(offset)).toEqual(first.subarray(end));
          return nativeWrite(file, bytes, offset);
        },
        async sync(file) {
          operations.push("sync");
          await file.sync();
        },
        async syncDirectory(file) {
          operations.push("sync directory");
          await file.sync();
        },
      };
      const anchor = value(
        await withEventLogWriter(
          { ...options, storeSetId },
          async (writer) => {
            const before = value(await writer.inspectFirstSegment());
            expect(await writer.checkScope()).toEqual({ ok: true, value: undefined });
            if (existing === "absent") {
              expect(before).toBeNull();
              await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
            } else {
              expect(before?.bytes).toEqual(prefix);
            }
            if (end > 0) {
              expect(await writer.appendPrepared(first, null)).toEqual({
                ok: false,
                error: "base_mismatch",
              });
              expect(await readFile(log)).toEqual(prefix);
            }
            const anchor = value(await writer.completeInitialization(first));
            if (before !== null) expect(anchor.identity).toBe(before.identity);
            expect(value(await writer.inspectFirstSegment())).toEqual({
              bytes: first,
              identity: anchor.identity,
            });
            return anchor;
          },
          io,
        ),
      );
      expect(operations).toEqual(
        existing === "complete" ? ["sync", "sync directory"] : ["write", "sync", "sync directory"],
      );
      expect(anchor).toMatchObject({
        end: first.length,
        lastCommitId: "cmt_test1",
        sha256: createHash("sha256").update(first).digest("hex"),
      });
      expect(await readFile(log)).toEqual(first);
    },
  );

  it.for(["different bytes", "extra bytes"] as const)(
    "holds an initializing writer after seeing %s on disk",
    async (mismatch, context) => {
      const { options, log } = await fixture(context);
      const first = initial().bytes;
      const existing =
        mismatch === "different bytes"
          ? Buffer.from("different")
          : Buffer.concat([first, Buffer.from("extra")]);
      await writeFile(log, existing);
      value(
        await withEventLogWriter(options, async (writer) => {
          expect(await writer.completeInitialization(first)).toEqual({
            ok: false,
            error: "base_mismatch",
          });
          expect(await writer.completeInitialization(first)).toEqual({
            ok: false,
            error: "writer_needs_recovery",
          });
          expect(value(await writer.inspectFirstSegment())?.bytes).toEqual(existing);
          expect(await writer.checkScope()).toEqual({ ok: true, value: undefined });
        }),
      );
      expect(await readFile(log)).toEqual(existing);
    },
  );

  it("validates the complete bounded original intent before opening the log", async (context) => {
    const { options, log } = await fixture(context);
    const otherProject = value(parseProjectId("prj_other"));
    const first = initial().bytes;
    const cases = [
      { bytes: first.subarray(0, first.length - 1), error: "invalid_commit" },
      { bytes: work().bytes, error: "store_set_mismatch" },
      { bytes: initial("other-store").bytes, error: "store_set_mismatch" },
      { bytes: initial(storeSetId, otherProject).bytes, error: "invalid_commit" },
      { bytes: Buffer.alloc(options.maxSegmentBytes + 1), error: "append_limit" },
    ];
    for (const { bytes, error } of cases) {
      expect(
        value(await withEventLogWriter(options, (writer) => writer.completeInitialization(bytes))),
      ).toEqual({
        ok: false,
        error,
      });
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("completes a stored intent after the new append limit is lowered", async (context) => {
    const { options, log } = await fixture(context);
    const first = initial().bytes;
    await writeFile(log, first.subarray(0, 7));
    const tightened = { ...options, maxAppendBytes: first.length - 1 };
    expect(await writeAndSync(tightened, first, null)).toEqual({
      ok: false,
      error: "append_limit",
    });
    expect(
      value(await withEventLogWriter(tightened, (writer) => writer.completeInitialization(first))),
    ).toMatchObject({
      ok: true,
      value: { end: first.length },
    });
    expect(await readFile(log)).toEqual(first);
  });

  it.for(["empty", "cut first", "first line", "cut second", "complete"] as const)(
    "recovers an ordinary intent with a matching %s tail",
    async (boundary, context) => {
      const { options, log } = await fixture(context);
      const first = initial().bytes;
      const firstAnchor = value(await writeAndSync(options, first, null));
      const earlier = work(8).bytes;
      const base = value(await writeAndSync(options, earlier, firstAnchor));
      const previous = Buffer.concat([first, earlier]);
      const intent = workAndPlan();
      const firstLineEnd = intent.bytes.indexOf(0x0a) + 1;
      const utf8Cut = intent.bytes.indexOf(Buffer.from("회")) + 1;
      expect(utf8Cut).toBeGreaterThan(1);
      expect(utf8Cut).toBeLessThan(firstLineEnd);
      const cuts = {
        empty: 0,
        "cut first": utf8Cut,
        "first line": firstLineEnd,
        "cut second": firstLineEnd + 15,
        complete: intent.bytes.length,
      };
      const cut = cuts[boundary];
      await appendFile(log, intent.bytes.subarray(0, cut));
      const operations: string[] = [];
      const io: EventLogFileIo = {
        async truncate(file, end) {
          operations.push(`truncate ${end}`);
          await file.truncate(end);
        },
        async write(file, bytes, offset) {
          operations.push("write");
          expect(bytes.subarray(offset)).toEqual(intent.bytes.subarray(firstLineEnd));
          return nativeWrite(file, bytes, offset);
        },
        async sync(file) {
          operations.push("sync");
          await file.sync();
        },
        async syncDirectory() {
          operations.push("sync directory");
        },
      };
      // Previously prepared bytes may exceed the current limit for new appends.
      const tightened = { ...options, maxAppendBytes: 1 };
      const disposition = value(
        value(
          await withEventLogWriter(
            tightened,
            (writer) => writer.recoverOrdinaryCommit(intent.bytes, base),
            io,
          ),
        ),
      );
      const expectedOperations = {
        empty: ["sync"],
        "cut first": [`truncate ${base.end}`, "sync"],
        "first line": ["write", "sync"],
        "cut second": [`truncate ${base.end + firstLineEnd}`, "write", "sync"],
        complete: ["sync"],
      };
      expect(operations).toEqual(expectedOperations[boundary]);
      if (cut < firstLineEnd) {
        expect(disposition).toEqual({ kind: "discarded", anchor: base });
        expect(await readFile(log)).toEqual(previous);
      } else {
        const completed = Buffer.concat([previous, intent.bytes]);
        expect(disposition).toEqual({
          kind: "completed",
          anchor: {
            end: completed.length,
            lastCommitId: intent.id,
            sha256: createHash("sha256").update(completed).digest("hex"),
            identity: base.identity,
          },
        });
        expect(await readFile(log)).toEqual(completed);
      }
    },
  );

  it.for(["different tail", "long tail", "wrong anchor", "replaced inode"] as const)(
    "leaves an ordinary log untouched and unflushed for a %s",
    async (mismatch, context) => {
      const { options, log } = await fixture(context);
      const first = initial().bytes;
      const base = value(await writeAndSync(options, first, null));
      const intent = workAndPlan().bytes;
      const tails = {
        "different tail": Buffer.from("different"),
        "long tail": Buffer.concat([intent, Buffer.from("extra")]),
        "wrong anchor": intent.subarray(0, 17),
        "replaced inode": intent.subarray(0, 17),
      };
      const before = Buffer.concat([first, tails[mismatch]]);
      if (mismatch === "replaced inode") await rename(log, `${log}.saved`);
      await writeFile(log, before);
      const expectedBase = mismatch === "wrong anchor" ? { ...base, sha256: "stale" } : base;
      const io = { write: vi.fn(nativeWrite), truncate: vi.fn(), sync: vi.fn() };

      expect(
        value(
          await withEventLogWriter(
            options,
            (writer) => writer.recoverOrdinaryCommit(intent, expectedBase),
            io,
          ),
        ),
      ).toEqual({ ok: false, error: "base_mismatch" });
      expect(io.truncate).not.toHaveBeenCalled();
      expect(io.write).not.toHaveBeenCalled();
      expect(io.sync).not.toHaveBeenCalled();
      expect(await readFile(log)).toEqual(before);
      if (mismatch === "replaced inode") expect(await readFile(`${log}.saved`)).toEqual(first);
    },
  );

  it("checks the complete original intent against the bounded prior ledger before touching it", async (context) => {
    const { options, log } = await fixture(context);
    const firstBytes = initial().bytes;
    const first = value(await writeAndSync(options, firstBytes, null));
    const earlier = work(8).bytes;
    const base = value(await writeAndSync(options, earlier, first));
    const previous = Buffer.concat([firstBytes, earlier]);
    const intent = workAndPlan().bytes;
    const duplicateEvent = value(
      prepareEventCommit([{ ...workEvent(9), id: "evt_test8" }], projectId, limits),
    ).bytes;
    const rejected = [
      { bytes: intent.subarray(0, intent.length - 1), error: "invalid_commit" },
      { bytes: firstBytes, error: "store_set_mismatch" },
      { bytes: earlier, error: "invalid_commit" },
      { bytes: duplicateEvent, error: "invalid_commit" },
      { bytes: intent, error: "append_limit", maxBytes: base.end + intent.length - 1 },
    ];
    const io = { write: vi.fn(nativeWrite), truncate: vi.fn(), sync: vi.fn() };
    for (const { bytes, error, maxBytes } of rejected) {
      expect(
        value(
          await withEventLogWriter(
            { ...options, maxAppendBytes: 1, maxSegmentBytes: maxBytes ?? options.maxSegmentBytes },
            (writer) => writer.recoverOrdinaryCommit(bytes, base),
            io,
          ),
        ),
      ).toEqual({ ok: false, error });
    }
    expect(io.truncate).not.toHaveBeenCalled();
    expect(io.write).not.toHaveBeenCalled();
    expect(io.sync).not.toHaveBeenCalled();
    expect(await readFile(log)).toEqual(previous);
  });

  it.for(["truncate", "write", "sync"] as const)(
    "leaves the intent unresolved after an ordinary recovery %s failure",
    async (failure, context) => {
      const { options, log } = await fixture(context);
      const first = initial().bytes;
      const base = value(await writeAndSync(options, first, null));
      const intent = workAndPlan().bytes;
      const firstLineEnd = intent.indexOf(0x0a) + 1;
      await appendFile(log, intent.subarray(0, firstLineEnd + 13));
      const io: EventLogFileIo = {
        async truncate(file, end) {
          await file.truncate(end);
          if (failure === "truncate") throw new Error("injected truncate failure");
        },
        async write(file, bytes, offset) {
          if (failure === "write") throw new Error("injected write failure");
          return nativeWrite(file, bytes, offset);
        },
        async sync() {
          throw new Error("injected sync failure");
        },
      };
      value(
        await withEventLogWriter(
          options,
          async (writer) => {
            expect(await writer.recoverOrdinaryCommit(intent, base)).toEqual({
              ok: false,
              error: failure === "sync" ? "sync_failed" : "append_uncertain",
            });
            expect(await writer.recoverOrdinaryCommit(intent, base)).toEqual({
              ok: false,
              error: "writer_needs_recovery",
            });
            expect(await writer.appendPrepared(intent, base)).toEqual({
              ok: false,
              error: "writer_needs_recovery",
            });
            expect(await writer.checkScope()).toEqual({ ok: true, value: undefined });
            const retained = failure === "sync" ? intent : intent.subarray(0, firstLineEnd);
            expect(value(await writer.inspectFirstSegment())?.bytes).toEqual(
              Buffer.concat([first, retained]),
            );
          },
          io,
        ),
      );
    },
  );

  it("snapshots an ordinary intent and base before any await and rejects overlapping operations", async (context) => {
    const { options, log } = await fixture(context);
    const first = initial().bytes;
    const base = { ...value(await writeAndSync(options, first, null)) };
    const intent = workAndPlan();
    const original = Buffer.from(intent.bytes);
    await appendFile(log, original.subarray(0, original.indexOf(0x0a) + 1));

    const result = value(
      await withEventLogWriter(options, async (writer) => {
        const pending = writer.recoverOrdinaryCommit(intent.bytes, base);
        intent.bytes.fill(0);
        base.end = 1;
        base.identity = "mutated";
        expect(await writer.recoverOrdinaryCommit(intent.bytes, base)).toEqual({
          ok: false,
          error: "append_busy",
        });
        expect(await writer.inspectFirstSegment()).toEqual({ ok: false, error: "append_busy" });
        return value(await pending);
      }),
    );
    expect(result).toMatchObject({
      kind: "completed",
      anchor: { lastCommitId: intent.id, end: first.length + original.length },
    });
    expect(await readFile(log)).toEqual(Buffer.concat([first, original]));
  });

  it("bounds inspection before reading the physical segment", async (context) => {
    const { options, log } = await fixture(context);
    await writeFile(log, Buffer.alloc(options.maxSegmentBytes + 1));
    value(
      await withEventLogWriter(options, async (writer) => {
        expect(await writer.inspectFirstSegment()).toEqual({ ok: false, error: "append_limit" });
        expect(await writer.checkScope()).toEqual({ ok: true, value: undefined });
      }),
    );
  });

  it("refuses a like-for-like inode replacement after inspecting the initializing prefix", async (context) => {
    const { options, log } = await fixture(context);
    const bytes = initial().bytes;
    const prefix = bytes.subarray(0, 7);
    await writeFile(log, prefix);
    value(
      await withEventLogWriter(options, async (writer) => {
        expect(value(await writer.inspectFirstSegment())?.bytes).toEqual(prefix);
        await rename(log, `${log}.saved`);
        await writeFile(log, prefix);
        expect(await writer.completeInitialization(bytes)).toEqual({
          ok: false,
          error: "base_mismatch",
        });
      }),
    );
    expect(await readFile(log)).toEqual(prefix);
    expect(await readFile(`${log}.saved`)).toEqual(prefix);
  });

  it("refuses to initialize a log that appears after an absent observation", async (context) => {
    const { options, log } = await fixture(context);
    const bytes = initial().bytes;
    value(
      await withEventLogWriter(options, async (writer) => {
        expect(value(await writer.inspectFirstSegment())).toBeNull();
        await writeFile(log, Buffer.alloc(0));
        expect(await writer.appendPrepared(bytes, null)).toEqual({
          ok: false,
          error: "base_mismatch",
        });
        expect(await writer.completeInitialization(bytes)).toEqual({
          ok: false,
          error: "base_mismatch",
        });
      }),
    );
    expect(await readFile(log)).toEqual(Buffer.alloc(0));
  });

  it("rechecks the event directory even when no log write is planned", async (context) => {
    const { options, log } = await fixture(context);
    const directory = dirname(log);
    value(
      await withEventLogWriter(options, async (writer) => {
        expect(value(await writer.inspectFirstSegment())).toBeNull();
        await rename(directory, `${directory}.saved`);
        await mkdir(directory);
        expect(await writer.checkScope()).toEqual({ ok: false, error: "unsafe_path" });
        expect(await writer.inspectFirstSegment()).toEqual({ ok: false, error: "unsafe_path" });
      }),
    );
  });

  it("finishes a read admitted before the callback exits", async (context) => {
    const { options, log } = await fixture(context);
    const bytes = initial().bytes;
    await writeFile(log, bytes);
    let inspecting: ReturnType<EventLogWriter["inspectFirstSegment"]> | undefined;
    value(
      await withEventLogWriter(options, (writer) => {
        inspecting = writer.inspectFirstSegment();
      }),
    );
    expect(await inspecting).toMatchObject({ ok: true, value: { bytes } });
  });

  it("keeps a fully written first intent unconfirmed after a reported sync failure", async (context) => {
    const { options, log } = await fixture(context);
    const bytes = initial().bytes;
    await writeFile(log, bytes.subarray(0, 7));
    const io: EventLogFileIo = {
      write: nativeWrite,
      async sync() {
        throw new Error("injected sync failure");
      },
    };
    value(
      await withEventLogWriter(
        options,
        async (writer) => {
          expect(await writer.completeInitialization(bytes)).toEqual({
            ok: false,
            error: "sync_failed",
          });
          expect(await writer.completeInitialization(bytes)).toEqual({
            ok: false,
            error: "writer_needs_recovery",
          });
          expect(value(await writer.inspectFirstSegment())?.bytes).toEqual(bytes);
        },
        io,
      ),
    );
    expect(await readFile(log)).toEqual(bytes);
  });

  it.for([
    ["symbolic link", symlink],
    ["hard link", link],
  ] as const)("refuses a log that is a %s", async ([, makeLink], context) => {
    const { options, log } = await fixture(context);
    const target = join(dirname(log), "different.jsonl");
    await writeFile(target, Buffer.alloc(0));
    await makeLink(target, log);
    expect(
      value(await withEventLogWriter(options, (writer) => writer.inspectFirstSegment())),
    ).toEqual({
      ok: false,
      error: "unsafe_path",
    });
    expect(await writeAndSync(options, initial().bytes, null)).toEqual({
      ok: false,
      error: "unsafe_path",
    });
    expect((await readFile(target)).length).toBe(0);
  });

  it("refuses to append when the held lock name is replaced", async (context) => {
    const { options, lock, log } = await fixture(context);
    const result = value(
      await withEventLogWriter(options, async (writer) => {
        await rename(lock, `${lock}.old`);
        await writeFile(lock, "new lock inode");
        expect(await writer.checkScope()).toEqual({ ok: false, error: "unsafe_path" });
        expect(await writer.inspectFirstSegment()).toEqual({ ok: false, error: "unsafe_path" });
        return writer.appendPrepared(initial().bytes, null);
      }),
    );
    expect(result).toEqual({ ok: false, error: "unsafe_path" });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("continues short successful writes and syncs the log once, then the directory for init", async (context) => {
    const { options, log } = await fixture(context);
    const operations: string[] = [];
    const first = initial();
    const io: EventLogFileIo = {
      async write(file, bytes, offset) {
        operations.push(`write-${offset}`);
        const length = offset === 0 ? 19 : bytes.length - offset;
        return (await file.write(bytes, offset, length, null)).bytesWritten;
      },
      async sync(file) {
        operations.push("sync-file");
        await file.sync();
      },
      async syncDirectory(file) {
        operations.push("sync-directory");
        await file.sync();
      },
    };
    const anchor = value(await writeAndSync(options, first.bytes, null, io));
    expect(operations).toEqual(["write-0", "write-19", "sync-file", "sync-directory"]);
    operations.length = 0;
    value(await writeAndSync(options, work().bytes, anchor, io));
    expect(operations).toEqual(["write-0", "write-19", "sync-file"]);
    expect(await readFile(log)).toEqual(Buffer.concat([first.bytes, work().bytes]));
  });

  it("preserves a partial append and refuses retry under the uncertain holder", async (context) => {
    const { options, log } = await fixture(context);
    const first = value(await writeAndSync(options, initial().bytes, null));
    const next = work().bytes;
    let syncCount = 0;
    let writeCount = 0;
    const io: EventLogFileIo = {
      async write(file, bytes, offset) {
        writeCount += 1;
        if (offset !== 0) throw new Error("injected second write error");
        return (await file.write(bytes, 0, 13, null)).bytesWritten;
      },
      async sync() {
        syncCount += 1;
      },
    };
    value(
      await withEventLogWriter(
        options,
        async (writer) => {
          expect(await writer.appendPrepared(next, first)).toEqual({
            ok: false,
            error: "append_uncertain",
          });
          expect(await writer.appendPrepared(next, first)).toEqual({
            ok: false,
            error: "writer_needs_recovery",
          });
        },
        io,
      ),
    );
    expect(writeCount).toBe(2);
    expect(syncCount).toBe(0);
    expect(await writeAndSync(options, next, first)).toEqual({ ok: false, error: "base_mismatch" });
    const actual = await readFile(log);
    expect(actual).toEqual(Buffer.concat([initial().bytes, next.subarray(0, 13)]));
    expect(scanEventLog(actual, projectId).verifiedEnd).toBe(first.end);
  });

  it("keeps a physically complete append without an anchor after reported file sync failure", async (context) => {
    const { options, log } = await fixture(context);
    const first = value(await writeAndSync(options, initial().bytes, null));
    const next = work();
    const io: EventLogFileIo = {
      write: nativeWrite,
      async sync() {
        throw new Error("injected file sync failure");
      },
    };
    expect(await writeAndSync(options, next.bytes, first, io)).toEqual({
      ok: false,
      error: "sync_failed",
    });
    const visible = await readFile(log);
    expect(visible).toEqual(Buffer.concat([initial().bytes, next.bytes]));
    expect(scanEventLog(visible, projectId).verifiedEnd).toBe(visible.length);
    expect(await writeAndSync(options, next.bytes, first)).toEqual({
      ok: false,
      error: "base_mismatch",
    });
  });

  it("warns about a failed close and preserves the original sync failure", async (context) => {
    const { options, log } = await fixture(context);
    const first = value(await writeAndSync(options, initial().bytes, null));
    const next = work().bytes;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const io: EventLogFileIo = {
      write: nativeWrite,
      async sync(file) {
        const close = file.close.bind(file);
        file.close = async () => {
          await close();
          throw new Error(`injected close failure for ${log}`);
        };
        throw new Error(`injected sync failure for ${log}`);
      },
    };
    try {
      expect(await writeAndSync(options, next, first, io)).toEqual({
        ok: false,
        error: "sync_failed",
      });
      expect(warn.mock.calls).toEqual([["workflow_event_log_close_failed"]]);
      expect(await readFile(log)).toEqual(Buffer.concat([initial().bytes, next]));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the first record without an anchor after reported directory sync failure", async (context) => {
    const { options, log } = await fixture(context);
    const first = initial().bytes;
    const io: EventLogFileIo = {
      write: nativeWrite,
      sync: (file) => file.sync(),
      async syncDirectory() {
        throw new Error("injected directory sync failure");
      },
    };
    expect(await writeAndSync(options, first, null, io)).toEqual({
      ok: false,
      error: "sync_failed",
    });
    expect(await readFile(log)).toEqual(first);
    expect(await writeAndSync(options, first, null)).toEqual({ ok: false, error: "base_mismatch" });
  });

  it("refuses a same-size edit made during sync instead of returning a conjectured hash", async (context) => {
    const { options, log } = await fixture(context);
    const existing = initial().bytes;
    const first = value(await writeAndSync(options, existing, null));
    const next = work().bytes;
    const io: EventLogFileIo = {
      write: nativeWrite,
      async sync(file) {
        await file.sync();
        const editing = await open(log, "r+");
        try {
          await editing.write(Buffer.from("!"), 0, 1, 0);
        } finally {
          await editing.close();
        }
      },
    };
    expect(await writeAndSync(options, next, first, io)).toEqual({
      ok: false,
      error: "append_uncertain",
    });
    const actual = await readFile(log);
    expect(actual.length).toBe(first.end + next.length);
    expect(actual[0]).toBe("!".charCodeAt(0));
  });

  it("applies both byte caps before appending", async (context) => {
    const { options, log } = await fixture(context);
    const first = initial().bytes;
    const next = work().bytes;
    expect(
      await writeAndSync({ ...options, maxAppendBytes: first.length - 1 }, first, null),
    ).toEqual({ ok: false, error: "append_limit" });
    await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    const base = value(
      await withEventLogWriter(options, async (writer) => {
        const rejected = writer.appendPrepared(Buffer.alloc(options.maxAppendBytes + 1), null);
        const admitted = writer.appendPrepared(first, null);
        expect(await rejected).toEqual({ ok: false, error: "append_limit" });
        return value(await admitted);
      }),
    );
    const limit = first.length + next.length - 1;
    const limited = { ...options, maxAppendBytes: next.length, maxSegmentBytes: limit };
    expect(await writeAndSync(limited, next, base)).toEqual({ ok: false, error: "append_limit" });
    expect(await readFile(log)).toEqual(first);
    value(await writeAndSync({ ...limited, maxSegmentBytes: limit + 1 }, next, base));
  });

  it.for(["return", "throw"] as const)(
    "holds the lease until an unawaited append drains on callback %s",
    async (mode, context) => {
      const { options, log } = await fixture(context);
      const first = initial().bytes;
      const expected = Buffer.from(first);
      const entered = signal();
      const resume = signal();
      let nestedOutcome: Promise<unknown> | undefined;
      let finishedWriter: EventLogWriter | undefined;
      const io: EventLogFileIo = {
        async write(file, bytes, offset) {
          entered.send();
          await resume.event;
          return nativeWrite(file, bytes, offset);
        },
        sync: (file) => file.sync(),
      };
      const running = withEventLogWriter(
        options,
        async (writer) => {
          finishedWriter = writer;
          nestedOutcome = writer.appendPrepared(first, null);
          expect(await writer.appendPrepared(first, null)).toEqual({
            ok: false,
            error: "append_busy",
          });
          expect(await writer.inspectFirstSegment()).toEqual({ ok: false, error: "append_busy" });
          expect(await writer.checkScope()).toEqual({ ok: false, error: "append_busy" });
          expect(await writer.completeInitialization(first)).toEqual({
            ok: false,
            error: "append_busy",
          });
          if (mode === "throw") throw new Error("callback failure");
          return 7;
        },
        io,
      );
      const outcome = running.then(
        (result) => result,
        (error: unknown) => error,
      );
      try {
        await entered.event;
        first.fill(0);
        expect(await withEventLogWriter(options, () => 10)).toEqual({
          ok: false,
          error: "writer_busy",
        });
      } finally {
        resume.send();
        await outcome;
      }
      if (mode === "throw") expect(await outcome).toEqual(new Error("callback failure"));
      else expect(await outcome).toEqual({ ok: true, value: 7 });
      expect(await nestedOutcome).toMatchObject({ ok: true });
      expect(await finishedWriter?.appendPrepared(expected, null)).toEqual({
        ok: false,
        error: "writer_scope_ended",
      });
      expect(await finishedWriter?.inspectFirstSegment()).toEqual({
        ok: false,
        error: "writer_scope_ended",
      });
      expect(await finishedWriter?.checkScope()).toEqual({
        ok: false,
        error: "writer_scope_ended",
      });
      expect(await finishedWriter?.completeInitialization(expected)).toEqual({
        ok: false,
        error: "writer_scope_ended",
      });
      expect(await readFile(log)).toEqual(expected);
    },
  );
});
