import { createHash } from "node:crypto";
import {
  access,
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

function work(sequence = 2, project = projectId) {
  const envelope = eventEnvelope(sequence, project);
  const workId = `wrk_test${sequence}`;
  const event = {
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
  return value(prepareEventCommit([event], project, limits));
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

  it.for([
    ["symbolic link", symlink],
    ["hard link", link],
  ] as const)("refuses a log that is a %s", async ([, makeLink], context) => {
    const { options, log } = await fixture(context);
    const target = join(dirname(log), "different.jsonl");
    await writeFile(target, Buffer.alloc(0));
    await makeLink(target, log);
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
    const base = value(await writeAndSync(options, first, null));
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
      expect(await readFile(log)).toEqual(expected);
    },
  );
});
