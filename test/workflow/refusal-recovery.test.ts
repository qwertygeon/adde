import { appendFile, readFile, unlink, writeFile } from "node:fs/promises";
import { describe, it, expect } from "vitest";
import {
  lookupCancellation,
  inspectCancellationClaim,
} from "../../src/workflow/storage/cancellation-history.js";
import { claimCancellation } from "../../src/workflow/storage/control-claim.js";
import { controlDigest, writeControlDigest } from "../../src/workflow/storage/control-receipts.js";
import { withinTransaction } from "../../src/workflow/storage/store-schema.js";
import { withEventLogWriter } from "../../src/workflow/storage/event-log-file.js";
import { readQueueHistory } from "../../src/workflow/storage/work-history.js";
import { readHistoryBoundary } from "../../src/workflow/storage/work-intent.js";
import { keyId, nonce, rows } from "./helpers/control-claim.js";
import { deliveryFixture } from "./helpers/control-delivery.js";
import {
  interruptRefusal,
  pendingRefusal,
  refusalFixture,
  stages,
} from "./helpers/control-refusal.js";
import { database, projectId, storeSetId, sqlite } from "./helpers/control-store.js";
import { migrate, preflight } from "./helpers/refusal-migration.js";
import { mustOk } from "./domain/helpers/fixtures.js";

describe("recovering a refusal before execution", () => {
  it("keeps an unreadable queue format separate from invalid submission data", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    const { anchor } = await s.read();
    await interruptRefusal(s, "committed intent");
    const { bytes } = pendingRefusal(s);
    const closed = database(s.queue, (db) => db);
    const result = mustOk(
      await withEventLogWriter(s.options, (writer) => writer.appendPrepared(bytes, anchor, closed)),
    );
    expect(result).toStrictEqual({ ok: false, error: "queue_read_failed" });
    expect(await readFile(s.log)).toEqual(before);
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(mustOk(await s.restart()).kind).toBe("discarded");
    expect(mustOk(await s.find("declined"))).toBeNull();
    expect(mustOk(await s.claim("declined"))).toMatchObject({ kind: "accepted" });
  });
  it("reports a failed queue read during the last check before appending", async (t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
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
        if (this.checking && sql === "PRAGMA main.user_version") {
          injected = true;
          throw new Error("fixture read failed");
        }
        return super.prepare(sql);
      }
    }
    const result = await claimCancellation(
      { DatabaseSync: Interrupted },
      s.options,
      s.settings,
      "first",
      s.body,
    );
    expect(injected).toBe(true);
    expect(result).toStrictEqual({ ok: false, error: "queue_read_failed" });
    expect(await readFile(s.log)).toEqual(before);
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(mustOk(await s.restart()).kind).toBe("discarded");
    expect(mustOk(await s.find())).toBeNull();
    expect(mustOk(await s.claim())).toMatchObject({ kind: "accepted" });
  });
  it.for(stages)("recovers only complete log records across %s", async (stage, t) => {
    const s = await refusalFixture(t);
    const before = await readFile(s.log);
    const prior = await s.read();
    await interruptRefusal(s, stage);
    const pending = stage !== "intent" && stage !== "confirmed";
    const complete = stage !== "intent" && stage !== "committed intent";
    const intent = pending ? pendingRefusal(s) : null;
    const after = await readFile(s.log);
    expect(s.counts()).toEqual(rows(0, 0, pending ? 1 : 0));
    if (intent) {
      expect(intent.mutation).toBe('{"claim":{"submissionId":"declined"}}');
      for (const item of [intent.events, intent.bytes.toString(), intent.mutation]) {
        for (const field of [
          nonce,
          s.target,
          "unregisteredPrivateAction",
          "mac",
          s.secret.toString("hex"),
        ])
          expect(item).not.toContain(field);
      }
      expect(after).toEqual(complete ? Buffer.concat([before, intent.bytes]) : before);
      expect(await s.find("declined")).toMatchObject({ error: "pending_commit" });
      expect(await s.claim("next")).toMatchObject({ error: "pending_commit" });
    }
    if (complete) await unlink(s.path);
    const restart = mustOk(await s.restart());
    expect(restart.kind).toBe(!pending ? "ready" : complete ? "completed" : "discarded");
    expect(restart.works).toEqual(prior.works);
    if (!complete) {
      expect(mustOk(await s.find("declined"))).toBeNull();
      expect(await readFile(s.log)).toEqual(before);
      mustOk(await s.claim("declined", s.sign({ op: "unregisteredPrivateAction" })));
    } else expect(await readFile(s.log)).toEqual(after);
    const receipt = mustOk(await s.find("declined"));
    expect(receipt).toMatchObject({
      kind: "refused",
      reason: "unregistered_operation",
      requestId: "ctl_Check",
    });
    if (complete && intent) expect(receipt?.eventId).toBe(intent.id);
    expect(mustOk(await s.restart()).kind).toBe("ready");
    expect(mustOk(await s.find("declined"))).toEqual(receipt);
    expect((await readFile(s.log, "utf8")).match(/control_request_refused/g)).toHaveLength(1);
    expect(s.counts()).toEqual(rows());
  });
  it.for([1, -1])(
    "rechecks a submission after discarding an incomplete prefix %s",
    async (n, t) => {
      const s = await refusalFixture(t);
      const before = await readFile(s.log);
      await interruptRefusal(s, "committed intent");
      const { bytes, id } = pendingRefusal(s);
      await appendFile(s.log, bytes.subarray(0, n));
      expect(mustOk(await s.restart()).kind).toBe("discarded");
      expect(await readFile(s.log)).toEqual(before);
      expect(mustOk(await s.find("declined"))).toBeNull();
      const again = mustOk(await s.claim("declined", s.sign({ op: "unregisteredPrivateAction" })));
      expect(again.kind).toBe("refused");
      if (again.kind === "refused") expect(again.eventId).not.toBe(id);
    },
  );
  it("blocks a replaced pending destination even with a complete refusal", async (t) => {
    const s = await refusalFixture(t);
    await interruptRefusal(s, "submission");
    s.change(
      "UPDATE commit_intents SET mutations_json=replace(mutations_json,'declined','replaced')",
    );
    const log = await readFile(s.log);
    expect((await s.restart()).ok).toBe(false);
    expect((await s.find("replaced")).ok).toBe(false);
    expect(s.counts()).toEqual(rows(0, 0, 1));
    expect(await readFile(s.log)).toEqual(log);
  });
  it("checks the refusal reason against each submission even if the delivery digest matches", async (t) => {
    const s = await deliveryFixture(t);
    await s.replay();
    mustOk(await migrate(s));
    mustOk(await s.claim("declined", Buffer.from("{}")));
    database(
      s.queue,
      (db) =>
        withinTransaction(db, "BEGIN IMMEDIATE", () => {
          db.exec(
            "UPDATE control_submissions SET kind=CASE kind WHEN 'refused' THEN 'replay' ELSE 'refused' END WHERE kind<>'original'",
          );
          writeControlDigest(db, controlDigest(db));
        }),
      false,
    );
    expect((await s.restart()).ok).toBe(false);
    expect((await s.publish("declined")).ok).toBe(false);
    expect((await s.publish("second")).ok).toBe(false);
    expect(await s.files()).toEqual([]);
  });
});

describe("independent history and response evidence", () => {
  it("requires format 4 in both readers and never treats the refusal as a replay", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await migrate(s));
    const receipt = mustOk(await s.claim("declined", s.sign({ op: "unregistered" })));
    if (receipt.kind !== "refused") throw Error("missing refusal");
    const prefix = await s.logBytes();
    const boundary = database(s.queue, (db) => readHistoryBoundary(db, s.options));
    const scope = { projectId, storeSetId };
    const identity = boundary.anchor.identity;
    const v4 = { prefix, boundary, identity };
    const query = { ...s.query, ...scope };
    const confirmed = { kind: "found", response: s.completed };
    expect(readQueueHistory(prefix, boundary).cancellations.refused.size).toBe(1);
    expect(() => readQueueHistory(prefix, s.base)).toThrow();
    expect(
      await lookupCancellation(query, { canReadHistory: () => true, confirmed: () => v4 }),
    ).toEqual(confirmed);
    expect(
      await lookupCancellation(query, {
        canReadHistory: () => true,
        confirmed: () => ({ ...v4, boundary: { ...boundary, queueFormat: 3 } }),
      }),
    ).toEqual({ kind: "unavailable" });
    expect(
      inspectCancellationClaim(
        {
          ...scope,
          kind: "replay",
          refusalId: receipt.eventId,
          requestId: s.query.requestId,
          keyId,
        },
        v4,
      ),
    ).toEqual({ kind: "unavailable" });
    s.change("UPDATE queue_meta SET control_sha256=NULL");
    expect(await s.lookup(false)).toEqual({ kind: "denied" });
    expect(await s.lookup()).toEqual(confirmed);
    expect(await preflight(s)).toMatchObject({ kind: "refused", reason: "nonce_reused" });
    expect((await s.publish("declined")).ok).toBe(false);
  });
  it.for([true, false])(
    "returns only the sender's result after a lost publication acknowledgement (ID present %s)",
    async (hasId, t) => {
      const s = await deliveryFixture(t);
      const nonceState = s.ledger();
      mustOk(await migrate(s));
      const input = hasId ? s.sign({ op: "unregistered" }) : Buffer.alloc(0);
      const code = hasId ? "unregistered_operation" : "invalid_input";
      const result = mustOk(await s.claim("other", input));
      if (result.kind !== "refused") throw Error("missing refusal");
      const answer = {
        v: 1,
        projectId,
        ...(hasId ? { requestId: "ctl_Check" } : {}),
        type: "control_request_refused",
        eventId: result.eventId,
        outcome: { code },
      };
      const bytes = Buffer.from(JSON.stringify(answer));
      await writeFile(s.names("other").final, bytes, { mode: 0o600, flag: "wx" });
      expect(mustOk(await s.receive("other"))).toBeNull();
      expect(mustOk(await s.publish("other"))).toBe("published");
      expect(await s.disk("other")).toEqual(bytes);
      expect(mustOk(await s.receive("other", () => false))).toBeNull();
      expect(mustOk(await s.receive("other"))).toStrictEqual(answer);
      expect(mustOk(await s.ack(s.completed!.eventId, "other"))).toBeNull();
      expect(mustOk(await s.ack(result.eventId, "other", () => false))).toBeNull();
      expect(s.state("other")).toBe("published");
      expect(s.state()).toBe("waiting");
      expect(mustOk(await s.ack(result.eventId, "other"))).toBe("collected");
      expect(await s.files()).toEqual([]);
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.find("other"))).toEqual(result);
      expect(mustOk(await s.publish("other"))).toBe("collected");
      expect(s.ledger()).toEqual(nonceState);
      expect(await s.lookup()).toEqual({ kind: "found", response: s.completed });
    },
  );
  it.for(["final", "part"] as const)(
    "resumes pre-upgrade original and replay %s bytes",
    async (which, t) => {
      const s = await deliveryFixture(t);
      const replay = await s.replay();
      const legacy = [
        [
          "first",
          {
            v: 1,
            projectId,
            requestId: "ctl_Check",
            type: "control_request_completed",
            eventId: s.completed!.eventId,
            outcome: s.completed!.outcome,
          },
        ],
        [
          "second",
          {
            v: 1,
            projectId,
            requestId: "ctl_Check",
            type: "control_request_refused",
            eventId: replay.receipt.eventId,
            outcome: { code: "nonce_reused" },
          },
        ],
      ] as const;
      for (const [id, prior] of legacy) {
        const bytes = Buffer.from(JSON.stringify(prior));
        await writeFile(s.names(id)[which], which === "part" ? bytes.subarray(0, -3) : bytes, {
          mode: 0o600,
          flag: "wx",
        });
      }
      mustOk(await migrate(s));
      mustOk(await s.claim("new", Buffer.alloc(0)));
      for (const [id, prior] of legacy) {
        expect(mustOk(await s.publish(id))).toBe("published");
        expect(await s.disk(id)).toEqual(Buffer.from(JSON.stringify(prior)));
        expect(mustOk(await s.ack(prior.eventId, id))).toBe("collected");
      }
      expect(await s.files()).toEqual([]);
      expect(s.state("new")).toBe("waiting");
    },
  );
});
