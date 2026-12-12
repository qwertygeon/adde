import { createHmac, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "vitest";
import {
  claimCancellation,
  findControlSubmission,
  type ClaimSettings,
} from "../../../src/workflow/storage/control-claim.js";
import { upgradeControlQueue } from "../../../src/workflow/storage/work-store-session.js";
import { recoverWorkStore } from "../../../src/workflow/storage/work-store.js";
import { makeSeqIds, mustOk } from "../domain/helpers/fixtures.js";
import { database, now, projectId, sqlite, workStore } from "./control-store.js";

export const nonce = "example_value_001";
export const keyId = "Example_key";
export type ClaimFixture = Awaited<ReturnType<typeof claimFixture>>;

export async function claimFixture(context: TestContext) {
  const store = await workStore(context);
  const work = await store.create();
  const { options, queue, runtime } = store;
  const target = work.created.work.id;
  mustOk(await upgradeControlQueue(sqlite, options));
  const directory = join(runtime, "capability-keys");
  await mkdir(directory, { mode: 0o700 });
  const change = (sql: string) => database(queue, (db) => db.exec(sql), false);
  async function addKey(id: string) {
    const secret = randomBytes(32);
    const path = join(directory, id + ".key");
    await writeFile(path, secret, { mode: 0o600, flag: "wx" });
    database(
      queue,
      (db) =>
        db
          .prepare(
            "INSERT INTO control_keys(key_id,holder_label,algorithm,key_version,secret_ref,issued_at) VALUES(?,'test','HMAC-SHA-256',1,?,?)",
          )
          .run(id, path, "2026-12-10T23:59:59.999Z"),
      false,
    );
    const sign = (changes: Record<string, unknown> = {}) => {
      const data = {
        v: 1,
        id: "ctl_Check",
        op: "work.cancel",
        projectId,
        requestedAt: now,
        nonce,
        target,
        ...changes,
      };
      const mac = createHmac("sha256", secret)
        .update(JSON.stringify(data, Object.keys(data).sort()))
        .digest("hex");
      return Buffer.from(JSON.stringify({ ...data, auth: { keyId: id, mac } }));
    };
    context.onTestFinished(() => {
      secret.fill(0);
    });
    return { sign, path, secret };
  }
  const key = await addKey(keyId);
  const settings: ClaimSettings = {
    clock: () => now,
    ids: makeSeqIds("Control"),
    maxRefusalBytes: 4096,
  };
  const body = key.sign();
  const claim = (
    submissionId = "first",
    bytes: Uint8Array = body,
    policy: Partial<ClaimSettings> = {},
  ) => claimCancellation(sqlite, options, { ...settings, ...policy }, submissionId, bytes);
  const find = (submissionId = "first") => findControlSubmission(sqlite, options, submissionId);
  const restart = () => recoverWorkStore(sqlite, options);
  function counts() {
    return database(queue, (db) =>
      db
        .prepare(
          `SELECT
    (SELECT count(*) FROM control_submissions WHERE kind='original') AS originals,
    (SELECT count(*) FROM control_submissions WHERE kind='replay') AS replays,
    (SELECT count(*) FROM control_nonces) AS nonces,
    (SELECT count(*) FROM control_nonce_windows) AS windows,
    (SELECT count(*) FROM commit_intents) AS pending`,
        )
        .get(),
    );
  }
  function revoke() {
    database(
      queue,
      (db) =>
        db
          .prepare(
            "UPDATE control_keys SET revoked_at=?,revocation_reason='example' WHERE key_id=?",
          )
          .run(now, keyId),
      false,
    );
  }
  return {
    ...store,
    ...key,
    body,
    target,
    work,
    settings,
    addKey,
    change,
    counts,
    claim,
    find,
    restart,
    revoke,
  };
}

export function rows(originals = 0, replays = 0, pending = 0) {
  return { originals, replays, nonces: originals, windows: originals, pending };
}
