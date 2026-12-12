import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "vitest";
import type { SqliteModule } from "../../../src/workflow/sqlite.js";
import {
  controlDigest,
  writeControlDigest,
} from "../../../src/workflow/storage/control-receipts.js";
import { verifyStoredControlRequest } from "../../../src/workflow/storage/control-reader.js";
import { withinTransaction } from "../../../src/workflow/storage/store-schema.js";
import { upgradeRefusalQueue } from "../../../src/workflow/storage/work-store-session.js";
import { mustOk } from "../domain/helpers/fixtures.js";
import type { ClaimFixture } from "./control-claim.js";
import { deliveryFixture } from "./control-delivery.js";
import { database, now, sqlite, type workStore } from "./control-store.js";

type Store = Awaited<ReturnType<typeof workStore>>;
export const migrate = (s: Store, engine: SqliteModule = sqlite) =>
  upgradeRefusalQueue(engine, s.options);
export const change = (s: Store, sql: string) => database(s.queue, (db) => db.exec(sql), false);
export const backups = async (s: Store) =>
  (await readdir(s.runtime)).filter((name) => name.startsWith("migration-queue-")).sort();
export const version = (s: Store) =>
  database(s.queue, (db) => db.prepare("PRAGMA user_version").get()?.["user_version"]);
export const ledger = (s: Store) =>
  database(s.queue, (db) =>
    db
      .prepare(
        "SELECT from_version, to_version, project_id, store_set_id, backup_name, backup_sha256, migrated_at, status FROM schema_migrations ORDER BY from_version",
      )
      .all(),
  );
export function backup(s: Store) {
  const name = ledger(s).find((row) => row["from_version"] === 3)?.["backup_name"];
  if (typeof name !== "string") throw Error("missing migration record");
  return join(s.runtime, name, "snapshot.sqlite");
}

export const preflight = (s: ClaimFixture) =>
  verifyStoredControlRequest(sqlite, s.body, {
    ...s.options,
    mode: "ordinary",
    expectedRestore: null,
    now,
  });

export async function deliveries(t: TestContext) {
  const s = await deliveryFixture(t);
  const second = await s.replay();
  const third = await s.replay("third");
  mustOk(await s.publish());
  mustOk(await s.publish("second"));
  mustOk(await s.ack(s.completed!.eventId));
  const freeze = async () => ({
    cursor: await s.read(),
    log: await s.logBytes(),
    digest: s.digest(),
    nonce: s.ledger(),
    // Each lookup owns the same exclusive log lease. Require all three to succeed.
    receipts: [
      mustOk(await s.find()),
      mustOk(await s.find("second")),
      mustOk(await s.find("third")),
    ],
    files: await s.files(),
    bytes: await s.disk("second"),
    deliveries: ["first", "second", "third"].map((id) => s.state(id)),
  });
  return { ...s, second, third, freeze };
}

/** Keep the live digest consistent. The snapshot must catch regressions independently. */
export function amend(s: Store, sql: string) {
  database(
    s.queue,
    (db) =>
      withinTransaction(db, "BEGIN IMMEDIATE", () => {
        db.exec(sql);
        writeControlDigest(db, controlDigest(db));
      }),
    false,
  );
}

export const cuts = [
  "moving",
  "plannedBefore",
  "plannedAfter",
  "appliedBefore",
  "appliedAfter",
] as const;
export function interrupt(point: (typeof cuts)[number]) {
  let hit = false;
  class Interrupted extends sqlite.DatabaseSync {
    private writing: "planned" | "applied" | null = null;
    override prepare(sql: string) {
      if (sql.startsWith("UPDATE schema_migrations SET status='applied'")) this.writing = "applied";
      return super.prepare(sql);
    }
    override exec(sql: string) {
      if (sql.startsWith("ALTER TABLE control_nonce_windows")) this.writing = "planned";
      const stage = sql === "COMMIT" ? this.writing : null;
      if (stage && point === stage + "Before") {
        hit = true;
        throw Error("transaction interrupted");
      }
      super.exec(sql);
      if (
        (point === "moving" && sql === "DROP TABLE prior_submissions") ||
        (stage && point === stage + "After")
      ) {
        hit = true;
        throw Error("lost SQLite response");
      }
      if (stage) this.writing = null;
    }
  }
  return { DatabaseSync: Interrupted, interrupted: () => hit };
}
