import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { controlKeyLifetimes } from "./control-reader.js";
import { isDeliveryState } from "./control-receipts.js";
import { REFUSAL_QUEUE_SCHEMA } from "./control-schema.js";
import { fail } from "./store-files.js";

const SUBMISSIONS = "submission_id, event_id, kind, delivery";
const WINDOWS = "key_id, nonce, acceptance_id, kind, retain_through_ms";

/** Keep both generations of the parent and child valid until the copy is complete. */
export function extendSubmissions(db: DatabaseSync) {
  db.exec("DROP INDEX submission_delivery");
  db.exec("ALTER TABLE control_nonce_windows RENAME TO prior_windows");
  db.exec("ALTER TABLE control_submissions RENAME TO prior_submissions");
  db.exec(REFUSAL_QUEUE_SCHEMA.control_submissions);
  db.exec(REFUSAL_QUEUE_SCHEMA.submission_delivery);
  db.exec(REFUSAL_QUEUE_SCHEMA.control_nonce_windows);
  db.exec(
    `INSERT INTO control_submissions (${SUBMISSIONS}) SELECT ${SUBMISSIONS} FROM prior_submissions`,
  );
  db.exec(`INSERT INTO control_nonce_windows (${WINDOWS}) SELECT ${WINDOWS} FROM prior_windows`);
  db.exec("DROP TABLE prior_windows");
  db.exec("DROP TABLE prior_submissions");
}

// A key's identity and issue details cannot change. Revocation is one-way.
// The old schema did not limit every text column. Keep raw bytes and NULL distinct
// and never copy an unbounded label, file name or reason into the host.
const IDENTITY = [
  "key_id",
  "restore_key_id",
  "holder_label",
  "algorithm",
  "key_version",
  "secret_ref",
  "issued_at",
];
const REVOCATION = ["revoked_at", "revocation_reason"];
const ALL = [...IDENTITY, ...REVOCATION, "last_verified_at"];
const CHUNK = 32768;

function keyReader(db: DatabaseSync) {
  const slices = ALL.map(
    (column) =>
      `CASE WHEN octet_length(${column}) = 0 THEN zeroblob(0) ELSE substr(CAST(${column} AS BLOB), first_byte, ${CHUNK}) END AS ${column}`,
  ).join(", ");
  const read = db.prepare(`SELECT ${slices} FROM main.control_keys
    CROSS JOIN (SELECT ? AS first_byte) WHERE key_id=?`);
  return (id: string, columns: string[]) => {
    const hash = createHash("sha256");
    for (let offset = 1; ; offset += CHUNK) {
      const row = read.get(offset, id);
      if (!row) fail("migration_failed");
      let more = false;
      for (const column of columns) {
        const piece = row[column];
        if (piece === null) hash.update("null:");
        else {
          if (!(piece instanceof Uint8Array)) fail("migration_failed");
          hash.update(String(piece.length) + ":").update(piece);
          if (piece.length === CHUNK) more = true;
        }
      }
      if (!more) return hash.digest("hex");
    }
  };
}

/** Pin even the keys without submissions across the snapshot and both commits. */
export function keyDigest(db: DatabaseSync) {
  const read = keyReader(db);
  const hash = createHash("sha256");
  let any = false;
  for (const { id } of controlKeyLifetimes(db)) {
    hash.update(read(id, ALL));
    any = true;
  }
  return any ? hash.digest("hex") : null;
}

const EVIDENCE = `SELECT s.submission_id, s.event_id, s.kind, s.delivery,
    w.key_id, w.nonce, w.retain_through_ms, n.request_id, n.consumed_at
  FROM main.control_submissions s LEFT JOIN main.control_nonce_windows w ON w.acceptance_id=s.event_id
  LEFT JOIN main.control_nonces n ON n.key_id=w.key_id AND n.nonce=w.nonce`;
const ORDER = { waiting: 0, published: 1, collected: 2 };

/** Both snapshots have already passed their respective event, shape and digest checks. */
export function requireRetainedControl(copy: DatabaseSync, current: DatabaseSync) {
  const oldKey = keyReader(copy),
    currentKey = keyReader(current);
  const usage = current.prepare(
    "SELECT 1 FROM main.control_keys WHERE key_id=? AND last_verified_at>=?",
  );
  for (const { id, revoked, verified } of controlKeyLifetimes(copy)) {
    if (verified !== null && !usage.get(id, verified)) fail("migration_failed");
    const columns = revoked ? [...IDENTITY, ...REVOCATION] : IDENTITY;
    if (oldKey(id, columns) !== currentKey(id, columns)) fail("migration_failed");
  }
  const lookup = current.prepare(EVIDENCE + " WHERE s.submission_id=?");
  for (const row of copy.prepare(EVIDENCE).iterate()) {
    const id = row["submission_id"];
    if (typeof id !== "string") fail("migration_failed");
    const now = lookup.get(id);
    const initial = row["delivery"],
      latest = now?.["delivery"];
    if (
      !isDeliveryState(initial) ||
      !isDeliveryState(latest) ||
      ORDER[latest] < ORDER[initial] ||
      !isDeepStrictEqual({ ...row, delivery: latest }, { ...now })
    )
      fail("migration_failed");
  }
}
