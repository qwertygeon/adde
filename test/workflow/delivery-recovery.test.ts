import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as leases from "../../src/workflow/storage/store-writer-lease.js";
import { mustOk, testDeps } from "./domain/helpers/fixtures.js";
import { deliveryFixture, type DeliveryFixture } from "./helpers/control-delivery.js";
import { sqlite, database, newWork, original } from "./helpers/control-store.js";
import * as responseFiles from "../../src/workflow/storage/control-response-file.js";
import { fail } from "../../src/workflow/storage/store-files.js";
import {
  publishCancellationResponse,
  startCancellationStore,
} from "../../src/workflow/storage/control-delivery.js";
import { commitWork } from "../../src/workflow/storage/work-store.js";
import { controlDigest, writeControlDigest } from "../../src/workflow/storage/control-receipts.js";

const conflict = { ok: false, error: "response_conflict" };
const cleanup = { ok: false, error: "response_cleanup_pending" };
const privateFile = { mode: 0o600, flag: "wx" } as const;
const bytes = (s: DeliveryFixture) => Buffer.from(JSON.stringify(s.completed));

describe("interrupted response file", () => {
  it.for(["empty", "prefix", "complete", "linked", "final"] as const)(
    "finishes the existing %s file and only records one publication",
    async (point, t) => {
      const s = await deliveryFixture(t);
      const { part, final } = s.names();
      const path = point === "final" ? final : part;
      const payload = bytes(s);
      const data = payload.subarray(
        0,
        point === "empty" ? 0 : point === "prefix" ? 19 : payload.length,
      );
      await writeFile(path, data, privateFile);
      if (point === "linked") await link(part, final);
      const identity = leases.fileIdentity(await lstat(path, { bigint: true }));
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.receive())).toBeNull();
      expect(mustOk(await s.ack(s.completed!.eventId))).toBeNull();
      expect(await readFile(path)).toEqual(data);
      expect(mustOk(await s.publish())).toBe("published");
      expect(await s.files()).toEqual([basename(final)]);
      const file = await lstat(final, { bigint: true });
      expect(leases.fileIdentity(file)).toBe(identity);
      expect(file.nlink).toBe(1n);
      expect(await s.disk()).toEqual(payload);
      expect(mustOk(await s.receive())).toEqual(s.completed);
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect((await lstat(final, { bigint: true })).ctimeNs).toBe(file.ctimeNs);
    },
  );
  it.for([
    "changed prefix",
    "long",
    "partial final",
    "different",
    "extra link",
    "separate",
    "incomplete pair",
    "third name",
    "symbolic link",
    "folder",
    "wrong mode",
    "writable folder",
    "folder link",
    "mixed case",
  ] as const)(
    "preserves a conflicting %s rather than replacing or adopting it",
    async (fault, t) => {
      const s = await deliveryFixture(t);
      const { part, final } = s.names();
      const outside = join(s.runtime, "unrelated");
      const payload = bytes(s);
      await writeFile(outside, payload, privateFile);
      switch (fault) {
        case "changed prefix":
          await writeFile(part, "wrong", privateFile);
          break;
        case "long":
          await writeFile(part, payload, privateFile);
          await truncate(part, payload.length + 1);
          break;
        case "partial final":
          await writeFile(final, payload.subarray(0, 2), privateFile);
          break;
        case "different":
          await writeFile(final, "private fixture detail", privateFile);
          break;
        case "extra link":
          await link(outside, part);
          break;
        case "separate":
          await writeFile(part, payload, privateFile);
          await writeFile(final, payload, privateFile);
          break;
        case "incomplete pair":
          await writeFile(part, payload.subarray(0, 1), privateFile);
          await link(part, final);
          break;
        case "third name":
          await link(outside, part);
          await link(part, final);
          break;
        case "symbolic link":
          await symlink(outside, final);
          break;
        case "folder":
          await mkdir(part);
          break;
        case "wrong mode":
          await writeFile(final, payload, privateFile);
          await chmod(final, 0o640);
          break;
        case "writable folder":
          await chmod(s.dir, 0o770);
          break;
        case "folder link":
          await rename(s.dir, s.dir + "-saved");
          await symlink(s.dir + "-saved", s.dir);
          break;
        case "mixed case": {
          const alias = join(s.dir, basename(final).toUpperCase());
          await writeFile(alias, payload, privateFile);
          const same = await lstat(final).then(
            () => true,
            () => false,
          );
          if (!same) {
            // Two distinct names on case-sensitive filesystems. The unrelated name is left alone.
            expect(mustOk(await s.publish())).toBe("published");
            expect(await readFile(alias)).toEqual(payload);
            expect(await s.files()).toHaveLength(2);
            return;
          }
          break;
        }
      }
      const snapshot = async () =>
        Promise.all(
          (await s.files()).map(async (name) => {
            const path = join(s.dir, name);
            const st = await lstat(path, { bigint: true });
            return [
              name,
              leases.fileIdentity(st),
              st.mode,
              st.nlink,
              st.ctimeNs,
              st.isFile() ? await readFile(path) : null,
            ];
          }),
        );
      const before = await snapshot();
      const digest = s.digest();
      expect(await s.publish()).toEqual(conflict);
      expect(await snapshot()).toEqual(before);
      expect(await readFile(outside)).toEqual(payload);
      expect(s.digest()).toEqual(digest);
      expect(s.state()).toBe("waiting");
    },
  );
  it.for(["published", "collected"] as const)(
    "does not remove a temporary name after %s",
    async (stage, t) => {
      const s = await deliveryFixture(t);
      const { part, final } = s.names();
      mustOk(await s.publish());
      if (stage === "collected") {
        mustOk(await s.ack(s.completed!.eventId));
        await writeFile(final, bytes(s), privateFile);
      }
      await link(final, part);
      expect(await s.publish()).toEqual(stage === "published" ? conflict : cleanup);
      expect(await s.ack(s.completed!.eventId)).toEqual(stage === "published" ? conflict : cleanup);
      if (stage === "published") expect(await s.receive()).toEqual(conflict);
      else expect(mustOk(await s.receive())).toBeNull();
      expect(await s.files()).toHaveLength(2);
      expect(s.state()).toBe(stage);
    },
  );
  it("keeps foreign content after publication and does not infer client receipt", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    const { final } = s.names();
    await unlink(final);
    await writeFile(final, "unrelated", privateFile);
    expect(await s.receive()).toEqual(conflict);
    expect(await s.ack(s.completed!.eventId)).toEqual(conflict);
    expect(await s.publish()).toEqual(conflict);
    expect(s.state()).toBe("published");
    expect(await readFile(final, "utf8")).toBe("unrelated");
  });
});

it.for(["last check", "next receipt", "file guard", "final path"] as const)(
  "also reports unresolved cleanup if startup fails on the %s",
  async (where, t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    mustOk(await s.ack(s.completed!.eventId));
    if (where === "next receipt" || where === "file guard") {
      const { answer } = await s.replay();
      mustOk(await s.publish("second"));
      mustOk(await s.ack(answer.eventId, "second"));
    }
    await writeFile(s.names().final, "unrelated", privateFile);
    let afterConflict = false,
      nextCheck = 0,
      finalPath = false;
    class Interrupted extends sqlite.DatabaseSync {
      override prepare(sql: string) {
        if (afterConflict && sql === "SELECT 1 FROM main.commit_intents LIMIT 1") {
          if (where === "file guard") {
            // First check resolves the second receipt. Its file guard runs another.
            if (++nextCheck === 2) return super.prepare("SELECT no_such_column_in_fixture");
          } else if (where === "final path") finalPath = true;
          else fail("store_set_diverged");
        }
        return super.prepare(sql);
      }
    }
    const check = leases.checkDirectory;
    const finish = vi.spyOn(leases, "checkDirectory").mockImplementation(async (dir) => {
      await check(dir);
      if (finalPath && dir.path === s.runtime) {
        finalPath = false;
        fail("unsafe_path");
      }
    });
    const real = responseFiles.responseFile;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const spy = vi.spyOn(responseFiles, "responseFile").mockImplementation(async (...args) => {
      const result = await real(...args);
      if (!result.ok && result.error === "response_conflict") afterConflict = true;
      return result;
    });
    try {
      expect(await startCancellationStore({ DatabaseSync: Interrupted }, s.options)).toEqual({
        ok: false,
        error:
          where === "file guard"
            ? "invalid_work_state"
            : where === "final path"
              ? "unsafe_path"
              : "store_set_diverged",
      });
      if (where === "file guard") expect(nextCheck).toBe(2);
      expect(afterConflict).toBe(true);
      expect(warn).toHaveBeenCalledExactlyOnceWith("workflow_response_cleanup_pending");
    } finally {
      finish.mockRestore();
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(s.state()).toBe("collected");
    expect(await s.disk()).toEqual(Buffer.from("unrelated"));
    expect(await startCancellationStore(sqlite, s.options)).toEqual(cleanup);
  },
);

describe("closing a delivery session", () => {
  for (const where of ["queue", "lease"]) {
    it.for(["published", "collected", "startup", "success"] as const)(
      "reports %s when the " + where + " also fails to close",
      async (stage, t) => {
        const s = await deliveryFixture(t);
        mustOk(await s.publish());
        if (stage === "collected" || stage === "startup") {
          mustOk(await s.ack(s.completed!.eventId));
        }
        if (stage !== "success") await writeFile(s.names().final, "other content", { mode: 0o600 });
        let insideDelivery = false;
        class Queue extends sqlite.DatabaseSync {
          private reading = false;
          override prepare(sql: string) {
            if (sql.includes("SELECT event_id,kind,delivery FROM main.control_submissions")) {
              this.reading = true;
              insideDelivery = true;
            }
            return super.prepare(sql);
          }
          override close() {
            super.close();
            if (this.reading && where === "queue") throw Error("fixture close error");
          }
        }
        const acquire = leases.acquireStoreWriterLease;
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const lease = vi
          .spyOn(leases, "acquireStoreWriterLease")
          .mockImplementation(async (...args) => {
            const result = await acquire(...args);
            if (!result.ok || where !== "lease") return result;
            const real = result.value;
            return {
              ok: true,
              value: {
                check: real.check,
                async close() {
                  await real.close();
                  if (insideDelivery) throw Error("fixture close error");
                },
              },
            };
          });
        try {
          const engine = { DatabaseSync: Queue };
          const result =
            stage === "startup"
              ? await startCancellationStore(engine, s.options)
              : await s.publish("first", engine);
          const final = where === "queue" ? "sqlite_close_failed" : "writer_close_failed";
          expect(insideDelivery).toBe(true);
          if (stage === "success") {
            expect(result).toEqual({ ok: false, error: final });
            expect(warn).toHaveBeenCalledTimes(1);
          } else {
            expect(result).toEqual(stage === "published" ? conflict : cleanup);
            expect(warn.mock.calls).toContainEqual(["workflow_response_final_check_failed", final]);
            expect(await s.disk()).toEqual(Buffer.from("other content"));
          }
          expect(JSON.stringify(warn.mock.calls)).not.toContain("fixture close error");
        } finally {
          lease.mockRestore();
          warn.mockRestore();
        }
        expect(s.state()).toBe(
          stage === "success" || stage === "published" ? "published" : "collected",
        );
        expect(mustOk(await s.restart()).kind).toBe("ready");
      },
    );
  }
});

describe("private response locations", () => {
  it.for(["config", "..internal"] as const)(
    "refuses delivery when the runtime is in a vault child named %s",
    async (child, t) => {
      const s = await deliveryFixture(t);
      const configRoot = join(s.options.vaultRoot, child);
      await rename(s.options.configRoot, configRoot);
      try {
        const result = await publishCancellationResponse(
          sqlite,
          { ...s.options, configRoot },
          "first",
        );
        expect(result).toEqual(conflict);
      } finally {
        await rename(configRoot, s.options.configRoot);
      }
      expect(s.state()).toBe("waiting");
      expect(await s.files()).toEqual([]);
      expect(mustOk(await s.publish())).toBe("published");
    },
  );

  it.for(["same", "child", "parent"] as const)(
    "preserves a response when the vault is its directory's %s",
    async (position, t) => {
      const s = await deliveryFixture(t);
      mustOk(await s.publish());
      const vaultRoot =
        position === "child" ? join(s.dir, "notes") : position === "same" ? s.dir : s.runtime;
      if (position === "child") await mkdir(vaultRoot);
      const root = await leases.observeDirectory(s.runtime);
      const dest = { ...s.options, root, vaultRoot, submissionId: "first" };
      for (const op of ["publish", "verify", "remove"] as const) {
        expect(await responseFiles.responseFile(dest, bytes(s), op, async () => {})).toEqual(
          conflict,
        );
      }
      expect(await s.disk()).toEqual(bytes(s));
      expect(s.state()).toBe("published");
    },
  );

  it.for(["payload", "directory"] as const)(
    "keeps a prior failure when closing a %s also fails",
    async (where, t) => {
      const s = await deliveryFixture(t);
      mustOk(await s.publish());
      const path = where === "payload" ? s.names().final : s.dir;
      const identity = leases.fileIdentity(await lstat(path, { bigint: true }));
      const file = await open(path, "r");
      const proto = Object.getPrototypeOf(file) as FileHandle;
      await file.close();
      const readStat = proto.stat;
      const modified = new WeakSet<FileHandle>();
      let failed = 0;
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      const spy = vi.spyOn(proto, "stat").mockImplementation(async function (
        this: FileHandle,
        options,
      ) {
        const stat = await readStat.call(this, options);
        if (
          !modified.has(this) &&
          "birthtimeNs" in stat &&
          leases.fileIdentity(stat) === identity
        ) {
          modified.add(this);
          const close = this.close.bind(this);
          this.close = async () => {
            await close();
            failed++;
            throw new Error("private close failure");
          };
        }
        return stat;
      });
      try {
        expect(await s.receive()).toEqual({ ok: false, error: "response_io_uncertain" });
        expect(warning).not.toHaveBeenCalled();
        const altered = Buffer.from("other");
        await writeFile(s.names().final, altered);
        expect(await s.receive()).toEqual(conflict);
        expect(warning).toHaveBeenCalledExactlyOnceWith("workflow_response_cleanup_failed");
        expect(await s.disk()).toEqual(altered);
        expect(failed).toBe(2);
      } finally {
        spy.mockRestore();
        warning.mockRestore();
      }
      expect(s.state()).toBe("published");
    },
  );
});

describe("control startup", () => {
  it("discovers collected files without resending any acknowledgement", async (t) => {
    const s = await deliveryFixture(t);
    const { answer } = await s.replay("copy");
    await s.replay("still-visible");
    await s.replay("waiting");
    for (const id of ["first", "copy", "still-visible"]) mustOk(await s.publish(id));
    const unrelated = join(s.dir, "not-a-submission.json");
    await writeFile(unrelated, "unrelated", privateFile);
    const visible = await s.disk("still-visible");
    const { final } = s.names();
    for (const [id, event] of [
      ["first", s.completed!.eventId],
      ["copy", answer.eventId],
    ] as const) {
      const interrupted = stopped(true);
      expect((await s.ack(event, id, () => true, interrupted.engine)).ok).toBe(false);
      expect(interrupted.reached()).toBe(true);
      expect(s.state(id)).toBe("collected");
    }
    const digest = s.digest(),
      log = await s.logBytes();
    expect(await readFile(final)).toEqual(bytes(s));
    expect(await s.files()).toHaveLength(4);
    for (let n = 0; n < 2; n++) {
      expect(mustOk(await startCancellationStore(sqlite, s.options))).toEqual({ checked: 2 });
      expect(s.digest()).toEqual(digest);
      expect(await s.files()).toEqual(
        [basename(unrelated), basename(s.names("still-visible").final)].sort(),
      );
      expect(await s.disk("still-visible")).toEqual(visible);
      expect(s.state("still-visible")).toBe("published");
      expect(s.state("waiting")).toBe("waiting");
      expect(mustOk(await s.receive())).toBeNull();
      expect(await s.logBytes()).toEqual(log);
    }
  });
  it("reports mismatched cleanup and still recovers other acknowledged submissions", async (t) => {
    const s = await deliveryFixture(t);
    const { answer } = await s.replay("second");
    for (const [id, event] of [
      ["first", s.completed!.eventId],
      ["second", answer.eventId],
    ] as const) {
      mustOk(await s.publish(id));
      const interrupted = stopped(true);
      expect((await s.ack(event, id, () => true, interrupted.engine)).ok).toBe(false);
      expect(s.state(id)).toBe("collected");
    }
    await writeFile(s.names().final, "different");
    expect(await startCancellationStore(sqlite, s.options)).toEqual(cleanup);
    expect(await s.files()).toEqual([basename(s.names().final)]);
    expect((await s.disk()).toString()).toBe("different");
    expect(mustOk(await s.receive())).toBeNull();
    expect(mustOk(await s.receive("second"))).toBeNull();
  });
  it("leaves unknown files alone even when nothing is waiting to be collected", async (t) => {
    const s = await deliveryFixture(t);
    const path = s.names("unknown").final;
    await writeFile(path, "other", privateFile);
    expect(mustOk(await startCancellationStore(sqlite, s.options))).toEqual({ checked: 0 });
    expect(await readFile(path, "utf8")).toBe("other");
    expect(s.state()).toBe("waiting");
  });
  it.for(["published", "collected"] as const)(
    "requires a fresh Work basis after delivery changes to %s",
    async (stage, t) => {
      const s = await deliveryFixture(t);
      if (stage === "collected") mustOk(await s.publish());
      const before = await s.read();
      const submission = { ...original, submissionId: "additional", pageId: "another" };
      const create = (basis: typeof before) => newWork(basis, "Another", submission).creation;
      const planned = create(before);
      const previous = await s.logBytes();
      if (stage === "published") mustOk(await s.publish());
      else mustOk(await s.ack(s.completed!.eventId));
      expect(await commitWork(sqlite, s.options, planned)).toEqual({
        ok: false,
        error: "stale_work_base",
      });
      expect(await s.logBytes()).toEqual(previous);
      const fresh = await s.read();
      expect(fresh).toEqual(before);
      expect(mustOk(await commitWork(sqlite, s.options, create(fresh))).kind).toBe("committed");
      expect((await s.read()).works).toHaveLength(2);
      expect(s.state()).toBe(stage);
      expect(await s.lookup()).toEqual({ kind: "found", response: s.completed });
    },
  );
});

describe("a second handler between the two Work leases", () => {
  it.for(["waiting", "published", "collected"] as const)(
    "leaves the other handler's %s completion alone",
    async (stage, t) => {
      const s = await deliveryFixture(t, "accepted");
      const acquire = leases.acquireStoreWriterLease;
      const interposed = vi.fn(async () => {
        expect((await s.history()).events.at(-1)?.type).toBe("work_canceled");
        const result = mustOk(await s.settle("first", { deps: testDeps("Second") }));
        if (!result) throw Error("missing completion");
        if (stage !== "waiting") mustOk(await s.publish());
        if (stage === "collected") mustOk(await s.ack(result.eventId));
        return { result, log: await s.logBytes(), files: await s.files(), digest: s.digest() };
      });
      const spy = vi
        .spyOn(leases, "acquireStoreWriterLease")
        .mockImplementationOnce(async (...args) => {
          const outcome = await acquire(...args);
          if (!outcome.ok) return outcome;
          const real = outcome.value;
          return {
            ok: true,
            value: {
              check: real.check,
              async close() {
                await real.close();
                await interposed();
              },
            },
          };
        });
      let returned;
      try {
        returned = await s.settle();
      } finally {
        spy.mockRestore();
      }
      expect(interposed).toHaveBeenCalledTimes(1);
      const snapshot = await interposed.mock.results[0]!.value;
      expect(mustOk(returned)).toEqual(stage === "waiting" ? snapshot.result : null);
      expect(s.state()).toBe(stage);
      expect(await s.files()).toEqual(snapshot.files);
      expect(await s.logBytes()).toEqual(snapshot.log);
      expect(s.digest()).toEqual(snapshot.digest);
      const history = await s.history();
      for (const type of ["work_canceled", "control_request_completed"])
        expect(history.events.filter((e) => e.type === type)).toHaveLength(1);
      expect(mustOk(await s.receive())).toEqual(stage === "published" ? snapshot.result : null);
      expect(await s.lookup()).toEqual({ kind: "found", response: snapshot.result });
    },
  );
  it.for(["published", "collected"])(
    "requires the completion proof even for a %s row with a matching digest",
    async (stage, t) => {
      const s = await deliveryFixture(t, "accepted");
      database(
        s.queue,
        (db) => {
          db.exec("BEGIN IMMEDIATE");
          db.prepare("UPDATE control_submissions SET delivery=?").run(stage);
          writeControlDigest(db, controlDigest(db));
          db.exec("COMMIT");
        },
        false,
      );
      for (const actual of [
        await s.publish(),
        await s.receive(),
        await s.settle(),
        await s.restart(),
      ])
        expect(actual).toEqual({ ok: false, error: "store_set_diverged" });
      expect(await s.files()).toEqual([]);
    },
  );
});

describe("file and directory synchronization", () => {
  it.for(["file", "linked", "final", "removed"] as const)(
    "resumes from an unconfirmed %s flush",
    async (where, t) => {
      const s = await deliveryFixture(t);
      const answer = s.completed!;
      if (where === "removed") mustOk(await s.publish());
      const folder = await open(s.dir, "r");
      const directory = leases.fileIdentity(await folder.stat({ bigint: true }));
      const proto = Object.getPrototypeOf(folder) as FileHandle;
      await folder.close();
      const sync = proto.sync;
      let dirs = 0,
        stopped = false;
      const spy = vi.spyOn(proto, "sync").mockImplementation(async function (this: FileHandle) {
        const st = await this.stat({ bigint: true });
        if (leases.fileIdentity(st) === directory) dirs++;
        const part = await lstat(s.names().part, { bigint: true }).then(
          (x) => leases.fileIdentity(x),
          () => null,
        );
        if (
          (where === "file" && part === leases.fileIdentity(st)) ||
          (where !== "file" && dirs === (where === "final" ? 2 : 1))
        ) {
          stopped = true;
          throw new Error("private failure");
        }
        return sync.call(this);
      });
      try {
        if (where === "removed") expect(await s.ack(answer.eventId)).toEqual(cleanup);
        else expect(await s.publish()).toEqual({ ok: false, error: "response_io_uncertain" });
      } finally {
        spy.mockRestore();
      }
      expect(stopped).toBe(true);
      expect(s.state()).toBe(where === "removed" ? "collected" : "waiting");
      expect(mustOk(await s.receive())).toBeNull();
      const names = await s.files();
      expect(names).toHaveLength(where === "removed" ? 0 : where === "linked" ? 2 : 1);
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.publish())).toBe(where === "removed" ? "collected" : "published");
      expect(mustOk(await s.receive())).toEqual(where === "removed" ? null : answer);
    },
  );
});

function stopped(afterCommit: boolean) {
  let reached = false;
  class Interrupted extends sqlite.DatabaseSync {
    private saving = false;
    override prepare(sql: string) {
      if (sql.includes("UPDATE main.control_submissions")) this.saving = true;
      return super.prepare(sql);
    }
    override exec(sql: string) {
      if (this.saving && sql === "COMMIT") {
        reached = true;
        if (afterCommit) super.exec(sql);
        throw Error("fixture response lost");
      }
      return super.exec(sql);
    }
  }
  return { engine: { DatabaseSync: Interrupted }, reached: () => reached };
}
describe("lost response status changes", () => {
  it.for([true, false])(
    "recovers the same final name after publication (committed %s)",
    async (after, t) => {
      const s = await deliveryFixture(t);
      const before = await s.logBytes();
      const original = s.digest();
      const stop = stopped(after);
      expect((await s.publish("first", stop.engine)).ok).toBe(false);
      expect(stop.reached()).toBe(true);
      const file = await stat(s.names().final, { bigint: true });
      expect(s.state()).toBe(after ? "published" : "waiting");
      expect(s.digest()?.["control_sha256"] === original?.["control_sha256"]).toBe(!after);
      expect(mustOk(await s.receive())).toEqual(after ? s.completed : null);
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.publish())).toBe("published");
      expect((await stat(s.names().final, { bigint: true })).ctimeNs).toBe(file.ctimeNs);
      expect(mustOk(await s.receive())).toEqual(s.completed);
      expect(await s.logBytes()).toEqual(before);
    },
  );
  it.for([true, false])(
    "checks the durable receipt on restart (committed %s)",
    async (after, t) => {
      const s = await deliveryFixture(t);
      const before = await s.logBytes();
      mustOk(await s.publish());
      const event = mustOk(await s.receive())!.eventId;
      const stop = stopped(after);
      expect((await s.ack(event, "first", () => true, stop.engine)).ok).toBe(false);
      expect(stop.reached()).toBe(true);
      expect(s.state()).toBe(after ? "collected" : "published");
      expect(await s.disk()).toEqual(bytes(s));
      mustOk(await s.restart());
      expect(mustOk(await s.receive())).toEqual(after ? null : s.completed);
      expect(await s.disk()).toEqual(bytes(s));
      expect(mustOk(await s.publish())).toBe(after ? "collected" : "published");
      expect(await s.files()).toHaveLength(after ? 0 : 1);
      expect(mustOk(await s.ack(event))).toBe("collected");
      expect(await s.files()).toEqual([]);
      expect(await s.logBytes()).toEqual(before);
    },
  );
  it("reports incomplete cleanup and preserves a different file after acknowledged collection", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    const event = s.completed!.eventId;
    const stop = stopped(true);
    expect((await s.ack(event, "first", () => true, stop.engine)).ok).toBe(false);
    await writeFile(s.names().final, "unrelated");
    expect(s.state()).toBe("collected");
    expect(mustOk(await s.receive())).toBeNull();
    expect(await s.ack(event)).toEqual(cleanup);
    expect(await s.publish()).toEqual(cleanup);
    expect(await readFile(s.names().final, "utf8")).toBe("unrelated");
    expect(await s.lookup()).toEqual({ kind: "found", response: s.completed });
  });
});
