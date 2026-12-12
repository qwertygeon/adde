import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "vitest";
import type { SqliteModule } from "../../../src/workflow/sqlite.js";
import {
  publishCancellationResponse,
  readCancellationResponse,
  collectCancellationResponse,
  type ConfirmDelivery,
} from "../../../src/workflow/storage/control-delivery.js";
import { mustOk } from "../domain/helpers/fixtures.js";
import { sqlite, database } from "./control-store.js";
import { settlementFixture } from "./settlement.js";

export const delivered: ConfirmDelivery = () => true;
export type DeliveryFixture = Awaited<ReturnType<typeof deliveryFixture>>;

export async function deliveryFixture(
  t: TestContext,
  start: "accepted" | "completed" | "planned" = "completed",
) {
  const s = await settlementFixture(t, start === "planned");
  const dir = join(s.runtime, "control-responses");
  await mkdir(dir, { mode: 0o700 });
  const { options } = s;
  const { projectId, storeSetId } = options;
  function names(submissionId = "first", project = projectId, set = storeSetId) {
    const stem = createHash("sha256")
      .update(JSON.stringify(["control-response-v1", project, set, submissionId]))
      .digest("hex");
    return { final: join(dir, stem + ".json"), part: join(dir, stem + ".part") };
  }
  const files = async () => (await readdir(dir)).sort();
  const disk = (id = "first") => readFile(names(id).final);
  const state = (id = "first") =>
    database(
      s.queue,
      (db) =>
        db.prepare("SELECT delivery FROM control_submissions WHERE submission_id=?").get(id)?.[
          "delivery"
        ],
    );
  const publish = (id = "first", engine: SqliteModule = sqlite) =>
    publishCancellationResponse(engine, options, id);
  const receive = (id = "first", check: ConfirmDelivery = delivered) =>
    readCancellationResponse(sqlite, options, id, check);
  const ack = (
    event: string,
    id = "first",
    check: ConfirmDelivery = delivered,
    engine: SqliteModule = sqlite,
  ) => collectCancellationResponse(engine, options, id, event, check);
  const ledger = () =>
    database(s.queue, (db) =>
      db
        .prepare(
          "SELECT n.key_id,n.request_id,n.nonce,n.consumed_at,w.acceptance_id,w.retain_through_ms FROM control_nonces n JOIN control_nonce_windows w USING(key_id,nonce) ORDER BY n.key_id,n.nonce",
        )
        .all(),
    );
  const result = async (id = "first") => {
    const outcome = mustOk(await s.settle(id));
    if (!outcome) throw new Error("expected a waiting response");
    return outcome;
  };
  const replay = async (id = "second") => {
    const receipt = mustOk(await s.claim(id));
    if (receipt.kind !== "refused") throw Error("expected a refusal");
    return { receipt, answer: await result(id) };
  };
  const completed = start === "accepted" ? null : await result();
  return {
    ...s,
    dir,
    names,
    files,
    disk,
    state,
    publish,
    receive,
    ack,
    result,
    replay,
    ledger,
    completed,
  };
}
