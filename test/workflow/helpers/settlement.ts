import { readFile } from "node:fs/promises";
import type { TestContext } from "vitest";
import type { SqliteModule } from "../../../src/workflow/sqlite.js";
import {
  settleCancellation,
  lookupStoredCancellation,
  type SettlementSettings,
} from "../../../src/workflow/storage/control-settlement.js";
import type { EventLogFileIo } from "../../../src/workflow/storage/event-log-file.js";
import { readQueueHistory } from "../../../src/workflow/storage/work-history.js";
import type { CancellationStoreOptions } from "../../../src/workflow/storage/work-store-session.js";
import { commitWork } from "../../../src/workflow/storage/work-store.js";
import { at, mustOk, testDeps } from "../domain/helpers/fixtures.js";
import { claimFixture } from "./control-claim.js";
import { database, projectId, sqlite } from "./control-store.js";

export const settings = (): SettlementSettings => ({
  deps: testDeps("Settlement"),
  clock: () => at("2026-12-12T00:05:00.000Z"),
  maxRefusalBytes: 4096,
});

export type SettlementFixture = Awaited<ReturnType<typeof settlementFixture>>;
export async function settlementFixture(context: TestContext, planned = false) {
  const store = await claimFixture(context);
  const plan = async () =>
    mustOk(await commitWork(sqlite, store.options, store.work.plan(await store.read())));
  if (planned) await plan();
  const first = mustOk(await store.claim());
  if (first.kind !== "accepted") throw Error("fixture expected acceptance");
  const policy = settings();
  const limits: CancellationStoreOptions = {
    ...store.options,
    maxReadSegmentBytes: store.options.maxSegmentBytes,
  };
  const settle = (
    submissionId = "first",
    overrides: Partial<SettlementSettings> = {},
    engine: SqliteModule = sqlite,
    io?: EventLogFileIo,
    options: CancellationStoreOptions = limits,
  ) => settleCancellation(engine, options, { ...policy, ...overrides }, submissionId, io);
  const query = { op: "work.cancel", target: store.target, requestId: first.requestId } as const;
  const lookup = (allow = true) => lookupStoredCancellation(sqlite, limits, query, () => allow);
  const log = () => readFile(store.log);
  const base = { projectId, storeSetId: store.options.storeSetId, queueFormat: 3 } as const;
  const history = async () => readQueueHistory(await log(), base);
  const digest = () =>
    database(store.queue, (db) =>
      db.prepare("SELECT receipt_sha256,control_sha256 FROM queue_meta").get(),
    );
  const pending = () =>
    database(store.queue, (db) =>
      db
        .prepare(
          "SELECT event_id,commit_id,prepared_log,log_failure,mutations_json FROM commit_intents",
        )
        .get(),
    );
  return {
    ...store,
    options: limits,
    plan,
    first,
    policy,
    settle,
    query,
    lookup,
    logBytes: log,
    history,
    base,
    digest,
    pending,
  };
}
