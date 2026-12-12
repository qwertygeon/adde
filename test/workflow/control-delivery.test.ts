import { readFile, stat, unlink } from "node:fs/promises";
import { basename } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  publishCancellationResponse,
  readCancellationResponse,
  collectCancellationResponse,
  type ConfirmDelivery,
} from "../../src/workflow/storage/control-delivery.js";
import { recoverWorkStore, readWorkStore } from "../../src/workflow/storage/work-store.js";
import { mustOk } from "./domain/helpers/fixtures.js";
import { sqlite, database } from "./helpers/control-store.js";
import { deliveryFixture } from "./helpers/control-delivery.js";
import { rows } from "./helpers/control-claim.js";

describe("submission-bound responses", () => {
  it.for(["completed", "planned"] as const)(
    "returns the confirmed %s outcome to the original until receipt",
    async (start, t) => {
      const s = await deliveryFixture(t, start);
      const response = s.completed!;
      const before = await s.logBytes(),
        seen = s.ledger(),
        digest = s.digest();
      expect(response.type).toBe("control_request_completed");
      expect(await s.lookup(false)).toEqual({ kind: "denied" });
      expect(s.state()).toBe("waiting");
      expect(mustOk(await s.receive())).toBeNull();
      expect(mustOk(await s.ack(response.eventId))).toBeNull();
      expect(await s.files()).toEqual([]);
      expect(mustOk(await s.publish())).toBe("published");
      const path = s.names().final;
      expect(await s.files()).toEqual([basename(path)]);
      const info = await stat(path, { bigint: true });
      expect(info.mode & 0o7777n).toBe(0o600n);
      expect(info.nlink).toBe(1n);
      expect(await s.disk()).toEqual(Buffer.from(JSON.stringify(response)));
      expect(s.state()).toBe("published");
      const published = s.digest();
      expect(published?.["control_sha256"]).not.toBe(digest?.["control_sha256"]);
      expect(mustOk(await s.publish())).toBe("published");
      expect(mustOk(await s.find())).toEqual(s.first);
      expect(mustOk(await s.settle())).toBeNull();
      const access = vi.fn<ConfirmDelivery>(() => true);
      const received = mustOk(await s.receive("first", access));
      expect(received).toEqual(response);
      expect(access).toHaveBeenCalledExactlyOnceWith({
        projectId: s.options.projectId,
        storeSetId: s.options.storeSetId,
        submissionId: "first",
        responseEventId: response.eventId,
      });
      expect(s.first.eventId).not.toBe(received?.eventId);
      expect(mustOk(await s.ack(s.first.eventId))).toBeNull();
      expect(mustOk(await s.receive())).toEqual(received);
      expect((await stat(path, { bigint: true })).ctimeNs).toBe(info.ctimeNs);
      expect(s.digest()).toEqual(published);
      expect(mustOk(await s.ack(received!.eventId))).toBe("collected");
      expect(s.state()).toBe("collected");
      expect(s.digest()?.["control_sha256"]).not.toBe(published?.["control_sha256"]);
      expect(s.digest()?.["receipt_sha256"]).toBe(digest?.["receipt_sha256"]);
      expect(mustOk(await s.ack(response.eventId))).toBe("collected");
      expect(mustOk(await s.restart()).kind).toBe("ready");
      expect(mustOk(await s.publish())).toBe("collected");
      expect(mustOk(await s.receive())).toBeNull();
      expect(mustOk(await s.settle())).toBeNull();
      expect(await s.lookup(false)).toEqual({ kind: "denied" });
      expect(await s.lookup()).toEqual({ kind: "found", response });
      expect(await s.files()).toEqual([]);
      expect(s.ledger()).toEqual(seen);
      expect(s.counts()).toEqual(rows(1));
      expect(await s.logBytes()).toEqual(before);
    },
  );
  it("can publish only a confirmed outcome and never settles a request implicitly", async (t) => {
    const s = await deliveryFixture(t, "accepted");
    const log = await s.logBytes();
    for (const id of ["first", "unknown"]) {
      expect(mustOk(await s.publish(id))).toBeNull();
      expect(mustOk(await s.receive(id))).toBeNull();
      expect(mustOk(await s.ack(s.first.eventId, id))).toBeNull();
    }
    expect(await s.logBytes()).toEqual(log);
    expect(await s.files()).toEqual([]);
    expect(s.state()).toBe("waiting");
    const response = await s.result();
    expect(mustOk(await s.publish())).toBe("published");
    expect(mustOk(await s.receive())).toEqual(response);
  });
  it("binds a copied request only to its own refusal, including case-distinct submissions", async (t) => {
    const s = await deliveryFixture(t);
    const original = s.completed!;
    const { receipt, answer } = await s.replay("First");
    expect(answer).toEqual({
      v: 1,
      projectId: s.options.projectId,
      requestId: original.requestId,
      type: "control_request_refused",
      eventId: receipt.eventId,
      outcome: { code: "nonce_reused" },
    });
    expect(s.names("First")).not.toEqual(s.names("first"));
    const before = await s.logBytes();
    expect(mustOk(await s.publish("First"))).toBe("published");
    expect(s.state()).toBe("waiting");
    expect(mustOk(await s.receive("First"))).toEqual(answer);
    expect(mustOk(await s.receive("first"))).toBeNull();
    expect(mustOk(await s.publish())).toBe("published");
    expect(mustOk(await s.receive())).toEqual(original);
    const copy = (await s.disk("First")).toString();
    for (const value of [
      s.first.eventId,
      original.eventId,
      s.body.toString(),
      s.ledger()[0]?.["nonce"],
      s.ledger()[0]?.["key_id"],
    ])
      expect(copy).not.toContain(value);
    expect(mustOk(await s.ack(receipt.eventId))).toBeNull();
    expect(mustOk(await s.ack(original.eventId, "First"))).toBeNull();
    expect(await s.files()).toHaveLength(2);
    expect(mustOk(await s.ack(answer.eventId, "First"))).toBe("collected");
    expect(mustOk(await s.receive("First"))).toBeNull();
    expect(mustOk(await s.find("First"))).toEqual(receipt);
    expect(mustOk(await s.settle("First"))).toBeNull();
    expect(await s.files()).toEqual([basename(s.names().final)]);
    expect(mustOk(await s.receive())).toEqual(original);
    expect(await s.logBytes()).toEqual(before);
    expect(s.counts()).toEqual(rows(1, 1));
  });
});

describe("trusted submission access", () => {
  it.for([
    "not entitled",
    "check failed",
    "truthy",
    "wrong store",
    "wrong submission",
    "wrong response",
    "mutated",
  ] as const)("does not expose or collect an answer when the binding is %s", async (why, t) => {
    const s = await deliveryFixture(t);
    const response = s.completed!;
    mustOk(await s.publish());
    const before = await s.disk(),
      digest = s.digest();
    const check: ConfirmDelivery = (b) => {
      switch (why) {
        case "not entitled":
          return false;
        case "check failed":
          throw Error("fixture private detail");
        case "truthy":
          return "yes" as unknown as boolean;
        case "wrong store":
          return b.storeSetId === "another";
        case "wrong submission":
          return b.submissionId === "First";
        case "wrong response":
          return b.responseEventId === s.first.eventId;
        case "mutated":
          Object.assign(b, { submissionId: "second" });
          return true;
      }
    };
    expect(mustOk(await s.receive("first", check))).toBeNull();
    expect(mustOk(await s.ack(response.eventId, "first", check))).toBeNull();
    expect(s.state()).toBe("published");
    expect(s.digest()).toEqual(digest);
    expect(await s.disk()).toEqual(before);
  });
  it.for(["", "../first", "a/b", "a\0b", "▶", "x".repeat(65)])(
    "rejects invalid daemon submission %s",
    async (id, t) => {
      const s = await deliveryFixture(t);
      const expected = { ok: false, error: "invalid_submission" };
      expect(await s.publish(id)).toEqual(expected);
      expect(await s.receive(id)).toEqual(expected);
      expect(await s.ack(s.completed!.eventId, id)).toEqual(expected);
      expect(await s.files()).toEqual([]);
    },
  );
  it.for(["another store", "maintenance", "too little read capacity"] as const)(
    "checks %s before accessing the destination",
    async (condition, t) => {
      const s = await deliveryFixture(t);
      const opts = { ...s.options };
      if (condition === "another store") opts.storeSetId = "different";
      if (condition === "maintenance") opts.setOperation = "incomplete";
      if (condition === "too little read capacity") {
        opts.maxSegmentBytes = opts.maxAppendBytes = 1;
        opts.maxReadSegmentBytes = (await s.logBytes()).length - 1;
      }
      const check = vi.fn(() => true);
      expect((await publishCancellationResponse(sqlite, opts, "first")).ok).toBe(false);
      expect(await s.files()).toEqual([]);
      mustOk(await s.publish());
      expect((await readCancellationResponse(sqlite, opts, "first", check)).ok).toBe(false);
      expect(
        (await collectCancellationResponse(sqlite, opts, "first", s.completed!.eventId, check)).ok,
      ).toBe(false);
      expect(check).not.toHaveBeenCalled();
      expect(s.state()).toBe("published");
    },
  );
  it("uses the confirmed response despite reduced limits for new log writes", async (t) => {
    const s = await deliveryFixture(t);
    const log = await s.logBytes();
    const o = {
      ...s.options,
      maxAppendBytes: 1,
      maxSegmentBytes: 1,
      maxReadSegmentBytes: log.length,
      writeLimits: { maxLineBytes: 1, maxCommitBytes: 1, maxDepth: 0 },
    };
    expect(mustOk(await publishCancellationResponse(sqlite, o, "first"))).toBe("published");
    expect(mustOk(await readCancellationResponse(sqlite, o, "first", () => true))).toEqual(
      s.completed,
    );
    expect(
      mustOk(
        await collectCancellationResponse(sqlite, o, "first", s.completed!.eventId, () => true),
      ),
    ).toBe("collected");
    expect(await s.logBytes()).toEqual(log);
  });
  it("does not downgrade a committed response to pending if the named file disappears", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    await unlink(s.names().final);
    const expected = { ok: false, error: "response_conflict" };
    expect(await s.publish()).toEqual(expected);
    expect(await s.receive()).toEqual(expected);
    expect(await s.ack(s.completed!.eventId)).toEqual(expected);
    expect(s.state()).toBe("published");
    expect(await s.files()).toEqual([]);
    expect(await s.lookup()).toEqual({ kind: "found", response: s.completed });
  });
  it("keeps already delivered outcomes out of history without read permission", async (t) => {
    const s = await deliveryFixture(t);
    mustOk(await s.publish());
    const result = mustOk(await s.receive());
    expect(result).toEqual(s.completed);
    mustOk(await s.ack(result!.eventId));
    const check = vi.fn(() => true);
    expect(await s.receive("first", check)).toEqual(await s.receive("never-claimed", check));
    expect(check).not.toHaveBeenCalled();
    expect(await s.lookup(false)).toEqual({ kind: "denied" });
    const rejected = await s.replay("another");
    expect(rejected.answer.outcome).toEqual({ code: "nonce_reused" });
    expect(mustOk(await s.publish("another"))).toBe("published");
    expect(mustOk(await s.receive("another"))).toEqual(rejected.answer);
    expect(s.counts()).toEqual(rows(1, 1));
    expect(mustOk(await readWorkStore(sqlite, s.options)).works).toHaveLength(1);
  });
  it("leaves the submission waiting while a completion has an unresolved intent", async (t) => {
    const s = await deliveryFixture(t, "accepted");
    let flushes = 0;
    const interrupted = await s.settle("first", {}, sqlite, {
      async write(handle, bytes, position) {
        return (await handle.write(bytes, position, bytes.length - position, null)).bytesWritten;
      },
      async sync(handle) {
        await handle.sync();
        if (++flushes === 2) throw Error("fixture");
      },
    });
    expect(interrupted).toEqual({ ok: false, error: "log_unflushable" });
    expect(flushes).toBe(2);
    expect(s.pending()?.["log_failure"]).toBe("log_unflushable");
    for (const result of [await s.publish(), await s.receive(), await s.ack("evt_unconfirmed")])
      expect(result.ok).toBe(false);
    expect(s.state()).toBe("waiting");
    expect(await s.files()).toEqual([]);
    expect((await recoverWorkStore(sqlite, s.options)).ok).toBe(false);
  });
  it("refuses to publish from a replaced queue digest", async (t) => {
    const s = await deliveryFixture(t);
    database(
      s.queue,
      (db) => db.exec("UPDATE control_submissions SET delivery='published'"),
      false,
    );
    expect(await s.publish()).toEqual({ ok: false, error: "store_set_diverged" });
    expect(await s.files()).toEqual([]);
  });
  it("keeps separate responses when an authenticated submission is refused by the domain", async (t) => {
    const s = await deliveryFixture(t, "accepted");
    await s.plan();
    const response = await s.result();
    expect(response.outcome).toMatchObject({ kind: "rejected", code: "revision_mismatch" });
    const copy = await s.replay();
    mustOk(await s.publish());
    mustOk(await s.publish("second"));
    expect(mustOk(await s.receive())).toEqual(response);
    expect(mustOk(await s.receive("second"))).toEqual(copy.answer);
    const remaining = await s.disk("second");
    const signed = s.body.toString();
    expect(await readFile(s.names().final, "utf8")).not.toContain(signed);
    mustOk(await s.ack(response.eventId));
    expect(await s.disk("second")).toEqual(remaining);
    expect(mustOk(await s.receive("second"))).toEqual(copy.answer);
  });
});
