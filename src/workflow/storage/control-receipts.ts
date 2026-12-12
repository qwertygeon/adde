import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isControlKeyId, isControlNonce } from "../control/envelope.js";
import { MAX_CONTROL_SKEW_MS, retainNonceThrough } from "../control/verify.js";
import { parseUtcInstant, type UtcInstant, type WorkId } from "../domain/index.js";
import {
  isIngressRefused,
  type CancellationAccepted,
  type ControlRefused,
  type IngressRefused,
  type ReplayRefused,
} from "./cancellation-codec.js";
import { entity, record } from "./event-fields.js";
import { fail } from "./store-files.js";
import { one } from "./store-schema.js";
import type { WorkHistory } from "./work-history.js";

export type DeliveryState = "waiting" | "published" | "collected";

export function isDeliveryState(value: unknown): value is DeliveryState {
  return value === "waiting" || value === "published" || value === "collected";
}

type ClaimEvent = CancellationAccepted | ControlRefused;

/** Transient evidence in the queue intent. Neither the request bytes nor the key are retained. */
export interface ClaimMutation {
  readonly submissionId: string;
  readonly target: WorkId;
  readonly nonce: string;
  readonly requestedAt: UtcInstant;
  readonly skewMs: number;
}
export type PendingClaim =
  | {
      readonly kind: "verified";
      readonly event: CancellationAccepted | ReplayRefused;
      readonly input: ClaimMutation;
      readonly retainThroughMs: number;
    }
  | {
      readonly kind: "refused";
      readonly event: IngressRefused;
      readonly input: Pick<ClaimMutation, "submissionId">;
    };

export function validSubmissionId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
}

function instant(value: unknown) {
  if (typeof value !== "string") fail("store_set_diverged");
  const time = parseUtcInstant(value);
  if (!time.ok || time.value !== value) fail("store_set_diverged");
  return time.value;
}

/** Reparse the durable mutation and require the same time window even if settings changed. */
export function pendingClaim(event: ClaimEvent, raw: unknown): PendingClaim {
  if (isIngressRefused(event)) {
    const submissionId = record(raw, ["submissionId"])?.["submissionId"];
    if (!validSubmissionId(submissionId)) fail("store_set_diverged");
    return { kind: "refused", event, input: { submissionId } };
  }
  const data = record(raw, ["submissionId", "target", "nonce", "requestedAt", "skewMs"]);
  const submissionId = data?.["submissionId"];
  const target = entity("work", data?.["target"]);
  const nonce = data?.["nonce"];
  const requestedAt = instant(data?.["requestedAt"]);
  const skewMs = data?.["skewMs"];
  const at = Date.parse(requestedAt),
    now = Date.parse(event.occurredAt);
  if (
    !validSubmissionId(submissionId) ||
    !target ||
    !isControlNonce(nonce) ||
    (event.type === "control_request_accepted" && event.payload.target !== target) ||
    typeof skewMs !== "number" ||
    !Number.isSafeInteger(skewMs) ||
    skewMs < 0 ||
    skewMs > MAX_CONTROL_SKEW_MS ||
    Math.abs(at - now) > skewMs
  )
    fail("store_set_diverged");
  return {
    kind: "verified",
    event,
    input: { submissionId, target, nonce, requestedAt, skewMs },
    retainThroughMs: retainNonceThrough(now, at, skewMs),
  };
}

export function requireUnusedSubmission(db: DatabaseSync, submissionId: string) {
  if (
    !validSubmissionId(submissionId) ||
    db.prepare("SELECT 1 FROM main.control_submissions WHERE submission_id=?").get(submissionId)
  )
    fail("invalid_submission");
}

export function requireClaimSlot(db: DatabaseSync, claim: PendingClaim) {
  requireUnusedSubmission(db, claim.input.submissionId);
  if (claim.kind === "refused") return;
  const { event, input } = claim;
  const { keyId } = event.payload;
  if (!db.prepare("SELECT 1 FROM main.control_keys WHERE key_id=?").get(keyId))
    fail("store_set_diverged");
  const used = !!db
    .prepare("SELECT 1 FROM main.control_nonces WHERE key_id=? AND nonce=?")
    .get(keyId, input.nonce);
  if (used !== (event.type === "control_request_refused")) fail("store_set_diverged");
}

// Key and nonce rows are not reconstructible from JSONL. Check both directions of each link.
// Bound text from the unconstrained nonce table before copying it out of SQLite.
const EVIDENCE = `SELECT s.submission_id, s.event_id, s.kind, s.delivery,
    w.kind AS owner, w.retain_through_ms,
    CASE WHEN octet_length(k.key_id) BETWEEN 1 AND 64 THEN k.key_id END AS key_id,
    CASE WHEN octet_length(n.nonce) BETWEEN 16 AND 128 THEN n.nonce END AS nonce,
    CASE WHEN octet_length(n.request_id) BETWEEN 5 AND 68 THEN n.request_id END AS request_id,
    CASE WHEN octet_length(n.consumed_at)=24 THEN n.consumed_at END AS consumed_at
  FROM main.control_submissions s
  LEFT JOIN main.control_nonce_windows w ON w.acceptance_id=s.event_id
  LEFT JOIN main.control_nonces n ON n.key_id=w.key_id AND n.nonce=w.nonce
  LEFT JOIN main.control_keys k ON k.key_id=n.key_id
  ORDER BY s.submission_id`;

export function controlDigest(db: DatabaseSync, history?: WorkHistory): string | null {
  if (!db.isTransaction) fail("invalid_work_state");
  const hash = createHash("sha256");
  const records = history?.cancellations;
  if (history && history.cancellations.refused.size) {
    // Only replays require an earlier acceptance under the same key.
    const usedKeys = new Set<string>();
    for (const event of history.events) {
      if (event.type === "control_request_accepted") usedKeys.add(event.payload.keyId);
      if (
        event.type === "control_request_refused" &&
        event.payload.reason === "nonce_reused" &&
        !usedKeys.has(event.payload.keyId)
      )
        fail("store_set_diverged");
    }
  }
  let originals = 0,
    refusals = 0,
    replays = 0;
  for (const row of db.prepare(EVIDENCE).iterate()) {
    const id = entity("event", row["event_id"]);
    if (!id || !validSubmissionId(row["submission_id"]) || !isDeliveryState(row["delivery"]))
      fail("store_set_diverged");
    if (row["kind"] === "original") {
      originals++;
      const key = row["key_id"],
        nonce = row["nonce"],
        requestId = entity("controlRequest", row["request_id"]);
      const time = instant(row["consumed_at"]);
      const through = row["retain_through_ms"];
      if (
        row["owner"] !== "original" ||
        !isControlKeyId(key) ||
        !isControlNonce(nonce) ||
        !requestId ||
        typeof through !== "number" ||
        !Number.isSafeInteger(through) ||
        through < Date.parse(time) ||
        through > Date.parse(time) + 2 * MAX_CONTROL_SKEW_MS
      )
        fail("store_set_diverged");
      if (records) {
        const record = records.accepted.get(id);
        const event = record?.event;
        if (
          !event ||
          (row["delivery"] !== "waiting" && !record.completion) ||
          event.payload.requestId !== requestId ||
          event.payload.keyId !== key ||
          event.occurredAt !== time
        )
          fail("store_set_diverged");
      }
    } else if (row["kind"] === "replay" || row["kind"] === "refused") {
      const replay = row["kind"] === "replay";
      if (replay) replays++;
      else refusals++;
      if (row["owner"] !== null) fail("store_set_diverged");
      if (records) {
        const event = records.refused.get(id);
        if (!event || (event.payload.reason === "nonce_reused") !== replay)
          fail("store_set_diverged");
      }
    } else fail("store_set_diverged");
    // Fixed column order. All accepted text is bounded ASCII, and the retention value is a safe integer.
    hash.update(JSON.stringify(Object.values(row))).update("\n");
  }
  const counts = one(
    db,
    `SELECT (SELECT count(*) FROM main.control_nonce_windows) AS windows,
    (SELECT count(*) FROM main.control_nonces) AS nonces`,
  );
  if (
    counts?.["windows"] !== BigInt(originals) ||
    counts["nonces"] !== BigInt(originals) ||
    (records &&
      (records.accepted.size !== originals || records.refused.size !== replays + refusals)) ||
    (replays > 0 && originals === 0)
  )
    fail("store_set_diverged");
  return originals + refusals === 0 ? null : hash.digest("hex");
}

// The queue cursor remains at the prior commit while the log is being flushed.
// Bind the control intent and its prepared-log hash outside the replaceable intent row.
function pendingDigest(db: DatabaseSync, confirmed: string | null): string | null {
  const row = one(
    db,
    `SELECT
    CASE WHEN octet_length(mutations_json) <= 524288 THEN mutations_json END AS changes,
    CASE WHEN octet_length(preconditions_json) <= 524288 THEN preconditions_json END AS checks, log_failure
    FROM main.commit_intents WHERE substr(mutations_json,1,9)='{"claim":'
      OR substr(mutations_json,1,14)='{"settlement":'`,
  );
  if (!row) return confirmed;
  const changes = row["changes"],
    checks = row["checks"];
  if (typeof changes !== "string" || typeof checks !== "string") fail("store_set_diverged");
  const kind = changes.startsWith('{"claim":') ? "pending-claim-v1" : "pending-settlement-v1";
  return createHash("sha256")
    .update(JSON.stringify([kind, confirmed, changes, checks, row["log_failure"]]))
    .digest("hex");
}

export function writeControlDigest(db: DatabaseSync, digest: string | null) {
  if (
    !db.isTransaction ||
    db.prepare("UPDATE main.queue_meta SET control_sha256=? WHERE singleton=1").run(digest)
      .changes !== 1
  )
    fail("store_set_diverged");
}

export function bindControlIntent(db: DatabaseSync, confirmed: string | null) {
  const digest = pendingDigest(db, confirmed);
  if (!digest || digest === confirmed) fail("store_set_diverged");
  writeControlDigest(db, digest);
}

export function verifiedControlDigest(db: DatabaseSync, history?: WorkHistory) {
  const digest = controlDigest(db, history);
  if (
    one(db, "SELECT control_sha256 FROM main.queue_meta WHERE singleton=1")?.["control_sha256"] !==
    pendingDigest(db, digest)
  )
    fail("store_set_diverged");
  return digest;
}

export function insertClaim(db: DatabaseSync, claim: PendingClaim, history: WorkHistory) {
  const kind =
    claim.kind === "refused"
      ? "refused"
      : claim.event.type === "control_request_accepted"
        ? "original"
        : "replay";
  db.prepare(
    `INSERT INTO main.control_submissions(submission_id,event_id,kind,delivery)
      VALUES(?,?,?,'waiting')`,
  ).run(claim.input.submissionId, claim.event.id, kind);
  if (claim.kind === "verified" && claim.event.type === "control_request_accepted") {
    const { event, input, retainThroughMs } = claim;
    const { keyId, requestId } = event.payload;
    db.prepare(
      `INSERT INTO main.control_nonces(key_id,nonce,request_id,consumed_at)
        VALUES(?,?,?,?)`,
    ).run(keyId, input.nonce, requestId, event.occurredAt);
    db.prepare(
      `INSERT INTO main.control_nonce_windows(key_id,nonce,acceptance_id,kind,retain_through_ms)
        VALUES(?,?,?,'original',?)`,
    ).run(keyId, input.nonce, event.id, retainThroughMs);
  }
  const digest = controlDigest(db, history);
  if (!digest) fail("store_set_diverged");
  writeControlDigest(db, digest);
}
