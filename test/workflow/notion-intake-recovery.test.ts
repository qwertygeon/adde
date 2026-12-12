import { appendFile, readFile, rename, readdir } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  contentHashOf,
  createNotionWork,
  createWork,
  executeCommand,
  notionDraft,
} from "../../src/workflow/domain/index.js";
import { withEventLogWriter } from "../../src/workflow/storage/event-log-file.js";
import { prepareEventCommit } from "../../src/workflow/storage/event-log.js";
import { createNotionIntake } from "../../src/workflow/storage/notion-intake.js";
import { receiptDigest } from "../../src/workflow/storage/work-receipts.js";
import {
  commitWork,
  readWorkStore,
  recoverWorkStore,
} from "../../src/workflow/storage/work-store.js";
import {
  upgradeControlQueue,
  upgradeRefusalQueue,
} from "../../src/workflow/storage/work-store-session.js";
import { mustCommit, mustOk, testDeps } from "./domain/helpers/fixtures.js";
import { database, now, original, projectId, sqlite } from "./helpers/control-store.js";
import { notionFixture, registration, type NotionFixture } from "./helpers/notion-intake.js";

const cuts = ["intent", "committed intent", "projection", "receipt", "after receipt"] as const;
async function interrupt(s: NotionFixture, point: (typeof cuts)[number]) {
  let observed = false;
  const stop = (): never => {
    observed = true;
    throw Error("fixture interrupted");
  };
  class Stop extends sqlite.DatabaseSync {
    private stage: "intent" | "receipt" | undefined;
    override prepare(sql: string) {
      if (sql.includes("INSERT INTO main.commit_intents")) this.stage = "intent";
      if (sql.includes("INSERT INTO event_observations") && point === "projection") stop();
      if (sql.includes("INSERT INTO work_receipts")) this.stage = "receipt";
      return super.prepare(sql);
    }
    override exec(sql: string) {
      if (sql === "COMMIT" && this.stage === point) stop();
      super.exec(sql);
      if (
        sql === "COMMIT" &&
        ((this.stage === "intent" && point === "committed intent") ||
          (this.stage === "receipt" && point === "after receipt"))
      )
        stop();
    }
  }
  const result = await createNotionIntake({ DatabaseSync: Stop }, s.options, s.host).poll("first");
  expect(observed).toBe(true);
  expect(result).toEqual({ ok: false, error: "store_unavailable" });
}

function pending(s: NotionFixture) {
  const row = database(s.queue, (db) =>
    db.prepare("SELECT prepared_log,mutations_json FROM commit_intents").get(),
  );
  const bytes = row?.["prepared_log"];
  const mutation = row?.["mutations_json"];
  if (!(bytes instanceof Uint8Array) || typeof mutation !== "string") throw Error("no intent");
  const { receipt } = JSON.parse(mutation) as { receipt: Record<string, string> };
  return { bytes: Buffer.from(bytes), receipt };
}

function interruptFinalCheck(
  s: NotionFixture,
  failure: "SQL" | "invalid JSON",
  target: "receipt" | "intent",
) {
  let injected = false;
  class Interrupted extends sqlite.DatabaseSync {
    private checking = false;
    private prepared = false;
    override location(name?: string) {
      const found = super.location(name);
      if (this.prepared && name === "main" && found === s.queue) this.checking = true;
      return found;
    }
    override prepare(sql: string) {
      if (sql.includes("INSERT INTO main.commit_intents")) this.prepared = true;
      if (this.checking) {
        const receipt = sql.includes("FROM work_receipts WHERE project_id = ? AND work_id = ?");
        const intent = sql.includes("AS mutation") && sql.includes("FROM main.commit_intents");
        if (failure === "SQL" && (target === "intent" ? intent : receipt)) {
          injected = true;
          throw Error("fixture read interrupted");
        }
        if (failure === "invalid JSON" && intent) {
          injected = true;
          return super.prepare(
            sql.replace("THEN mutations_json END AS mutation", "THEN '{' END AS mutation"),
          );
        }
      }
      return super.prepare(sql);
    }
  }
  return { db: { DatabaseSync: Interrupted }, injected: () => injected };
}

describe("initial draft publication and recovery", () => {
  for (const route of ["poll", "wake"] as const) {
    it.for(["SQL", "invalid JSON"] as const)(
      `preserves the final storage diagnostic for ${route} on %s`,
      async (failure, t) => {
        const s = await notionFixture(t);
        const before = await readFile(s.log);
        const check = interruptFinalCheck(s, failure, "intent");
        const intake = createNotionIntake(check.db, s.options, {
          ...s.host,
          verifyWake: async () => true,
        });
        const result =
          route === "poll" ? await intake.poll("first") : await intake.wake("first", {});
        const error = failure === "SQL" ? "queue_read_failed" : "invalid_commit";
        expect(check.injected()).toBe(true);
        expect(await readFile(s.log)).toEqual(before);
        expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 1 });
        expect(mustOk(await recoverWorkStore(sqlite, s.options)).kind).toBe("discarded");
        expect(mustOk(await s.intake().poll("first")).kind).toBe("committed");
        expect(s.diagnostics).toEqual([error]);
        expect(result).toEqual({ ok: false, error });
      },
    );
  }

  it.for(["SQL", "invalid JSON"] as const)(
    "distinguishes final receipt checks before a pending append for %s",
    async (failure, t) => {
      const s = await notionFixture(t);
      const first = mustOk(await s.intake().poll("first"));
      mustOk(await upgradeControlQueue(sqlite, s.options));
      const before = await readFile(s.log);
      const basis = await s.read();
      const work = basis.works[0]!;
      const plan = mustCommit(
        executeCommand(testDeps("Plan"), work, {
          kind: "start_planning",
          meta: { now: original.receivedAt, actorSource: "adde_self" },
          expectedRevision: work.work.revision,
        }),
      );
      const change = {
        basis,
        expected: { revision: work.work.revision, commitSeq: work.commitSeq },
        commit: plan.commit,
      };
      const check = interruptFinalCheck(s, failure, "receipt");
      const result = await commitWork(check.db, s.options, change);
      expect(check.injected()).toBe(true);
      expect(result).toEqual({
        ok: false,
        error: failure === "SQL" ? "queue_read_failed" : "invalid_commit",
      });
      expect(await readFile(s.log)).toEqual(before);
      expect(mustOk(await recoverWorkStore(sqlite, s.options)).kind).toBe("discarded");
      expect(mustOk(await s.intake().poll("first"))).toEqual({ ...first, kind: "replayed" });
      expect(
        mustOk(await commitWork(sqlite, s.options, { ...change, basis: await s.read() })).kind,
      ).toBe("committed");
    },
  );

  it.for(cuts)("preserves only a complete creation across %s", async (point, t) => {
    const s = await notionFixture(t);
    const before = await readFile(s.log);
    await interrupt(s, point);
    const intent = point === "intent" || point === "after receipt" ? null : pending(s);
    const complete = point !== "intent" && point !== "committed intent";
    if (intent) {
      expect(await readFile(s.log)).toEqual(
        complete ? Buffer.concat([before, intent.bytes]) : before,
      );
      expect(await readWorkStore(sqlite, s.options)).toMatchObject({
        ok: false,
        error: "pending_commit",
      });
    }
    const recovered = mustOk(await recoverWorkStore(sqlite, s.options));
    expect(recovered.kind).toBe(!intent ? "ready" : complete ? "completed" : "discarded");
    expect(recovered.works).toHaveLength(complete ? 1 : 0);
    expect(s.counts()).toEqual({
      receipts: complete ? 1 : 0,
      aliases: 0,
      conflicts: 0,
      pending: 0,
    });
    const reader = s.intake({ deps: testDeps("Retry") });
    const first = mustOk(await reader.poll("first"));
    expect(first.kind).toBe(complete ? "replayed" : "committed");
    if (intent && complete) expect(first.receipt).toEqual(intent.receipt);
    if (intent && !complete) expect(first.workId).not.toBe(intent.receipt["workId"]);
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).kind).toBe("ready");
    expect(mustOk(await reader.poll("first"))).toEqual({ ...first, kind: "replayed" });
    expect((await readFile(s.log, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  it("discards an incomplete line before accepting a fresh snapshot", async (t) => {
    const s = await notionFixture(t);
    const before = await readFile(s.log);
    await interrupt(s, "committed intent");
    const { bytes } = pending(s);
    await appendFile(s.log, bytes.subarray(0, -1));
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).kind).toBe("discarded");
    expect(await readFile(s.log)).toEqual(before);
    expect(s.counts()?.["receipts"]).toBe(0);
    expect(mustOk(await s.intake().poll("first")).kind).toBe("committed");
  });

  it("checks pending evidence before completing the original log line", async (t) => {
    const s = await notionFixture(t);
    await interrupt(s, "projection");
    const { receipt } = pending(s);
    const before = await readFile(s.log);
    for (const change of [
      null,
      { receivedAt: now },
      { submittedAt: original.receivedAt },
      { submissionId: "other" },
      { instruction: "edited", fingerprint: contentHashOf("edited") },
    ]) {
      const data = JSON.stringify({ receipt: change ? { ...receipt, ...change } : null });
      database(
        s.queue,
        (db) => db.prepare("UPDATE commit_intents SET mutations_json=?").run(data),
        false,
      );
      expect((await recoverWorkStore(sqlite, s.options)).ok).toBe(false);
      expect((await readWorkStore(sqlite, s.options)).ok).toBe(false);
      expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 1 });
      expect(await readFile(s.log)).toEqual(before);
    }
  });

  it.for([
    "DELETE FROM work_receipts",
    "UPDATE work_receipts SET submitted_at='2026-12-11T00:00:00.000Z'",
    "UPDATE work_receipts SET received_at='2026-12-12T00:01:00.000Z'",
    "UPDATE work_receipts SET submission_id='different'",
    "UPDATE work_receipts SET result_slot='other'",
    "UPDATE work_receipts SET evidence='other'",
    "UPDATE work_receipts SET commit_id='cmt_another'",
  ])("checks the original receipt despite a recomputed digest %#", async (sql, t) => {
    const s = await notionFixture(t);
    mustOk(await s.intake().poll("first"));
    const before = await readFile(s.log);
    database(
      s.queue,
      (db) => {
        db.exec(sql);
        db.prepare("UPDATE queue_meta SET receipt_sha256=?").run(receiptDigest(db));
      },
      false,
    );
    expect((await readWorkStore(sqlite, s.options)).ok).toBe(false);
    expect((await recoverWorkStore(sqlite, s.options)).ok).toBe(false);
    expect(await s.intake().poll("first")).toEqual({ ok: false, error: "store_unavailable" });
    expect(await readFile(s.log)).toEqual(before);
  });

  it("rebuilds the receipt reference and preserves it across queue upgrades and planning", async (t) => {
    const s = await notionFixture(t);
    const reader = s.intake();
    const first = mustOk(await reader.poll("first"));
    const basis = await s.read();
    const work = basis.works[0]!;
    await rename(s.projection, s.projection + ".saved");
    const names = await readdir(s.runtime);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (names.includes("projection.sqlite" + suffix)) {
        expect(await recoverWorkStore(sqlite, s.options)).toMatchObject({ error: "unsafe_path" });
        await rename(s.projection + suffix, s.projection + ".saved" + suffix);
      }
    }
    expect(mustOk(await recoverWorkStore(sqlite, s.options)).works).toEqual(basis.works);
    mustOk(await upgradeControlQueue(sqlite, s.options));
    mustOk(await upgradeRefusalQueue(sqlite, s.options));
    const planned = mustCommit(
      executeCommand(testDeps("Plan"), work, {
        kind: "start_planning",
        meta: { now: original.receivedAt, actorSource: "adde_self" },
        expectedRevision: work.work.revision,
      }),
    );
    mustOk(
      await commitWork(sqlite, s.options, {
        basis: await s.read(),
        expected: { revision: work.work.revision, commitSeq: work.commitSeq },
        commit: planned.commit,
      }),
    );
    expect(mustOk(await reader.poll("first"))).toEqual({ ...first, kind: "replayed" });
    expect((await s.read()).works[0]?.work.state).toBe("PLANNING");
    expect(mustOk(await reader.poll("another"))).toEqual({ ...first, kind: "linked" });
  });
});

describe("only the verified intake may persist a Notion draft", () => {
  it("cannot reuse a plain receipt reference or an authentic engine result on a generic path", async (t) => {
    const s = await notionFixture(t);
    const source = mustOk(await s.intake().poll("first"));
    const request = notionDraft(registration, source.receipt);
    if (!request) throw Error("missing initial proof");
    const deps = testDeps("Copy");
    expect(createWork(deps, request).kind).toBe("rejected");
    expect(createNotionWork(deps, { ...request }).kind).toBe("rejected");
    expect(createNotionWork(deps, JSON.parse(JSON.stringify(request)) as typeof request).kind).toBe(
      "rejected",
    );
    const { commit } = mustCommit(createNotionWork(deps, request));
    const empty = await notionFixture(t);
    const basis = await empty.read();
    const before = await readFile(empty.log);
    expect(await commitWork(sqlite, empty.options, { basis, commit, expected: null })).toEqual({
      ok: false,
      error: "invalid_submission",
    });
    const { bytes } = mustOk(prepareEventCommit(commit.events, projectId));
    const direct = mustOk(
      await withEventLogWriter(empty.options, (w) => w.appendPrepared(bytes, basis.anchor)),
    );
    expect(direct).toEqual({ ok: false, error: "invalid_commit" });
    for (const changes of [
      { actorSource: "human_local" },
      { actor: { kind: "user", id: "name" } },
      { causationId: "evt_cause" },
      { correlationId: "other" },
    ]) {
      expect(prepareEventCommit([{ ...commit.events[0], ...changes }], projectId).ok).toBe(false);
    }
    const event = commit.events[0];
    if (event?.type !== "work_created") throw Error("missing event");
    for (const change of [
      { title: "external" },
      { objective: original.instruction },
      { source: { ...request.source, submitterId: "author" } },
      { source: { kind: "notion_submission", receiptId: "unknown" } },
    ]) {
      expect(
        prepareEventCommit([{ ...event, payload: { ...event.payload, ...change } }], projectId).ok,
      ).toBe(false);
    }
    expect(await readFile(empty.log)).toEqual(before);
    expect((await empty.read()).works).toHaveLength(0);
  });
});
