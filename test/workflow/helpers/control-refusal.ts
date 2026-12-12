import { expect } from "vitest";
import type { TestContext } from "vitest";
import { claimCancellation } from "../../../src/workflow/storage/control-claim.js";
import { mustOk } from "../domain/helpers/fixtures.js";
import { claimFixture, type ClaimFixture } from "./control-claim.js";
import { database, sqlite } from "./control-store.js";
import { migrate } from "./refusal-migration.js";

export async function refusalFixture(t: TestContext) {
  const s = await claimFixture(t);
  mustOk(await migrate(s));
  return { ...s, options: { ...s.options, maxReadSegmentBytes: s.options.maxSegmentBytes } };
}

export const stages = [
  "intent",
  "committed intent",
  "projection",
  "submission",
  "confirmed",
] as const;

export async function interruptRefusal(s: ClaimFixture, point: (typeof stages)[number]) {
  let observed = false;
  const stop = () => {
    observed = true;
    throw new Error("fixture interruption");
  };
  class Interrupted extends sqlite.DatabaseSync {
    private writing: "intent" | "final" | undefined;
    override prepare(sql: string) {
      if (sql.includes("INSERT INTO main.commit_intents")) this.writing = "intent";
      if (sql.includes("INSERT INTO event_observations") && point === "projection") stop();
      if (sql.includes("INSERT INTO main.control_submissions")) {
        this.writing = "final";
        if (point === "submission") stop();
      }
      return super.prepare(sql);
    }
    override exec(sql: string) {
      if (sql === "COMMIT" && this.writing === "intent" && point === "intent") stop();
      super.exec(sql);
      if (sql !== "COMMIT") return;
      if (
        (this.writing === "intent" && point === "committed intent") ||
        (this.writing === "final" && point === "confirmed")
      )
        stop();
    }
  }
  const result = await claimCancellation(
    { DatabaseSync: Interrupted },
    s.options,
    s.settings,
    "declined",
    s.sign({ op: "unregisteredPrivateAction" }),
  );
  expect(observed).toBe(true);
  expect(result.ok).toBe(false);
}

export function pendingRefusal(s: ClaimFixture) {
  const data = database(s.queue, (db) =>
    db.prepare("SELECT event_id,prepared_log,mutations_json,events_json FROM commit_intents").get(),
  );
  const line = data?.["prepared_log"];
  if (!(line instanceof Uint8Array)) throw new Error("missing pending refusal");
  return {
    bytes: Buffer.from(line),
    id: data?.["event_id"],
    mutation: data?.["mutations_json"],
    events: data?.["events_json"],
  };
}
