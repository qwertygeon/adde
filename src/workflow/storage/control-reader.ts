import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isSafeSegment, projectPaths } from "../../shared/paths.js";
import { isControlKeyId } from "../control/envelope.js";
import {
  prepareControlRequest,
  type ControlCheck,
  type ControlReader,
  type VerifiedReplay,
  type RestoreBoundary,
  type StoredCapability,
  type Verification,
} from "../control/verify.js";
import { parseUtcInstant, type ProjectId } from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import { controlKeyPath, KEY_BYTES, readControlKey } from "./control-key-file.js";
import { requireControlSchema, type ControlFormat } from "./control-schema.js";
import {
  checkDatabase,
  observeDatabase,
  InitializationError,
  withDatabase,
  type InitializationPaths,
  type DatabaseObservation,
} from "./store-files.js";
import { readControlMigrations } from "./store-migration-records.js";
import { one, statement, withinTransaction } from "./store-schema.js";
import { fileIdentity, observeDirectory, type PhysicalDirectory } from "./store-writer-lease.js";

export interface StoredControlOptions extends Omit<Verification, "restore"> {
  readonly configRoot: string;
  readonly projectSlug: string;
  readonly storeSetId: string;
  /** From the independently confirmed history for this set. Never infer absence from the queue. */
  readonly expectedRestore: (RestoreBoundary & { readonly storeSetId: string }) | null;
}

class QueueMismatch extends Error {}

function instant(raw: unknown) {
  if (typeof raw !== "string") throw new QueueMismatch();
  const parsed = parseUtcInstant(raw);
  if (!parsed.ok || parsed.value !== raw) throw new QueueMismatch();
  return parsed.value;
}

// SQLite trim() without an explicit set only removes ordinary spaces. Check
// for content outside controls and Unicode whitespace without loading the text.
const REASON_CONTENT =
  "*[^\u0001-\u0020\u007f-\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]*";
// Limit the work on a reason before inspecting its contents on every restore check.
const MAX_REASON_BYTES = 64 * 1024;
const LIFETIME = `CASE WHEN octet_length(issued_at) = 24 THEN issued_at END AS issued,
  CASE WHEN length(CAST(revoked_at AS BLOB)) = 24 THEN revoked_at
       WHEN revoked_at IS NOT NULL THEN 1 END AS revoked,
  CASE WHEN octet_length(revocation_reason) BETWEEN 1 AND ${MAX_REASON_BYTES} THEN
       instr(revocation_reason,char(0))=0 AND revocation_reason GLOB ?
       WHEN revocation_reason IS NOT NULL THEN 0 END AS reason_present,
  CASE WHEN restore_key_id IS NULL THEN NULL
       WHEN octet_length(restore_key_id) BETWEEN 1 AND 64 AND EXISTS (
         SELECT 1 FROM main.control_keys AS root
          WHERE root.key_id = control_keys.restore_key_id AND root.restore_key_id = root.key_id
       ) THEN restore_key_id ELSE 1 END AS restore_id`;

function lifetime(row: Readonly<Record<string, unknown>>) {
  const restoreKeyId = row["restore_id"];
  if (restoreKeyId !== null && !isControlKeyId(restoreKeyId)) throw new QueueMismatch();
  const issuedAt = instant(row["issued"]);
  const revokedAt = row["revoked"] === null ? null : instant(row["revoked"]);
  if (
    revokedAt === null
      ? row["reason_present"] !== null
      : revokedAt < issuedAt || row["reason_present"] !== 1n
  )
    throw new QueueMismatch();
  return { issuedAt, revokedAt, restoreKeyId };
}

/** Migration must validate issue and revocation evidence without opening any key files. */
export function* controlKeyLifetimes(db: DatabaseSync) {
  const rows = statement(
    db,
    `SELECT ${LIFETIME},
    CASE WHEN octet_length(key_id) BETWEEN 1 AND 64 THEN key_id END AS key_id,
    CASE WHEN octet_length(last_verified_at)=24 THEN last_verified_at
         WHEN last_verified_at IS NOT NULL THEN 1 END AS verified
    FROM main.control_keys ORDER BY key_id`,
  );
  for (const row of rows.iterate(REASON_CONTENT)) {
    const { issuedAt, revokedAt } = lifetime(row);
    const id = row["key_id"];
    const verified = row["verified"] === null ? null : instant(row["verified"]);
    if (
      !isControlKeyId(id) ||
      (verified !== null && (verified < issuedAt || (revokedAt !== null && verified > revokedAt)))
    )
      throw new QueueMismatch();
    yield { id, verified, revoked: revokedAt !== null };
  }
}

function keyRecord(db: DatabaseSync, root: PhysicalDirectory, keyId: string) {
  const row = one(
    db,
    `SELECT
       ${LIFETIME},
       algorithm = 'HMAC-SHA-256' AND key_version = 1 AS supported,
       secret_ref = ? AS expected_file
     FROM main.control_keys WHERE key_id = ? LIMIT 2`,
    REASON_CONTENT,
    controlKeyPath(root, keyId),
    keyId,
  );
  if (!row) return;
  return {
    ...lifetime(row),
    usable: row["supported"] === 1n && row["expected_file"] === 1n,
  };
}

/** A missing file is never evidence of revocation. Row membership, not clock order, identifies prior keys. */
function earlierKeysRevoked(db: DatabaseSync, freshKeyId: string): boolean {
  const rows = statement(
    db,
    `SELECT ${LIFETIME} FROM main.control_keys WHERE restore_key_id IS NOT ?`,
  );
  for (const row of rows.iterate(REASON_CONTENT, freshKeyId)) {
    if (lifetime(row).revokedAt === null) return false;
  }
  return true;
}

function readBoundary(
  db: DatabaseSync,
  root: PhysicalDirectory,
  projectId: ProjectId,
  storeSetId: string,
  format: ControlFormat,
): RestoreBoundary | null {
  try {
    readControlMigrations(db, projectId, storeSetId, format);
  } catch (cause) {
    if (cause instanceof InitializationError && cause.code === "migration_failed")
      throw new QueueMismatch();
    throw cause;
  }
  const rows = statement(
    db,
    `SELECT
       singleton=1 AND project_id=? AND store_set_id=? AS expected_store,
       CASE WHEN length(CAST(latest_restore_key_id AS BLOB)) <= 64 THEN latest_restore_key_id
            WHEN latest_restore_key_id IS NOT NULL THEN 1 END AS fresh,
       CASE WHEN length(CAST(disabled_at AS BLOB))=24 THEN disabled_at
            WHEN disabled_at IS NOT NULL THEN 1 END AS disabled,
       CASE WHEN disabled_reason IN ('requested','restored') THEN disabled_reason
            WHEN disabled_reason IS NOT NULL THEN 1 END AS reason,
       CASE WHEN length(CAST(restore_detected_at AS BLOB))=24 THEN restore_detected_at
            WHEN restore_detected_at IS NOT NULL THEN 1 END AS detected
     FROM main.queue_meta LIMIT 2`,
  ).all(projectId, storeSetId);
  const row = rows[0];
  if (rows.length !== 1 || row?.["expected_store"] !== 1n) throw new QueueMismatch();
  const reason = row["reason"];
  const detected = row["detected"] === null ? null : instant(row["detected"]);
  const disabled = row["disabled"] === null ? null : instant(row["disabled"]);
  if (
    (disabled === null) !== (reason === null) ||
    reason === 1n ||
    (reason === "restored") !== (detected !== null) ||
    (detected !== null && detected !== disabled)
  )
    throw new QueueMismatch();
  const fresh = row["fresh"];
  if (fresh === null) {
    if (
      detected !== null ||
      db.prepare("SELECT 1 FROM main.control_keys WHERE restore_key_id IS NOT NULL LIMIT 1").get()
    )
      throw new QueueMismatch();
    return null;
  }
  if (!isControlKeyId(fresh)) throw new QueueMismatch();
  const origin = keyRecord(db, root, fresh);
  if (
    !origin ||
    origin.restoreKeyId !== fresh ||
    !origin.usable ||
    (detected !== null && (origin.issuedAt !== detected || origin.revokedAt !== null)) ||
    (detected === null && !earlierKeysRevoked(db, fresh))
  )
    throw new QueueMismatch();
  const active = statement(
    db,
    `SELECT ${LIFETIME} FROM main.control_keys WHERE revoked_at IS NULL AND restore_key_id=?`,
  );
  for (const row of active.iterate(REASON_CONTENT, fresh)) {
    if (lifetime(row).issuedAt < origin.issuedAt) throw new QueueMismatch();
  }
  return {
    projectId,
    detectedAt: origin.issuedAt,
    freshKeyId: fresh,
    phase: detected === null ? "completed" : "recovering",
  };
}

function readerFor(
  db: DatabaseSync,
  root: PhysicalDirectory,
  projectId: ProjectId,
  restore: RestoreBoundary | null,
  secret: Buffer,
): ControlReader {
  return {
    capability(project, keyId): StoredCapability {
      if (project !== projectId) throw new QueueMismatch();
      const key = keyRecord(db, root, keyId);
      if (!key) return { status: "unknown" };
      if (key.revokedAt !== null) return { status: "revoked" };
      if (key.restoreKeyId !== (restore?.freshKeyId ?? null)) return { status: "prior" };
      if (!key.usable || !readControlKey(root, keyId, secret)) return { status: "unavailable" };
      return {
        status: "active",
        projectId,
        keyId,
        restoreKeyId: key.restoreKeyId,
        algorithm: "HMAC-SHA-256",
        keyVersion: 1,
        secret,
      };
    },
    earlierKeysRevoked(boundary) {
      if (
        !restore ||
        boundary.projectId !== projectId ||
        boundary.freshKeyId !== restore.freshKeyId
      )
        throw new QueueMismatch();
      return earlierKeysRevoked(db, restore.freshKeyId);
    },
    nonceUsed(project, keyId, nonce) {
      if (project !== projectId) throw new QueueMismatch();
      return (
        db
          .prepare("SELECT 1 FROM main.control_nonces WHERE key_id=? AND nonce=? LIMIT 1")
          .get(keyId, nonce) !== undefined
      );
    },
  };
}

/** New verification on the same queue transaction as the claim. Only an unrestored set is supported. */
export function verifyInClaim(
  db: DatabaseSync,
  paths: InitializationPaths,
  bytes: Uint8Array,
  input: Omit<Verification, "mode" | "restore"> & { readonly storeSetId: string },
  onReplay: (request: VerifiedReplay) => void,
): ControlCheck {
  if (
    !db.isTransaction ||
    db.location("main") !== paths.queue ||
    realpathSync.native(paths.queue) !== paths.queue
  )
    throw new QueueMismatch();
  const prepared = prepareControlRequest(bytes, { ...input, mode: "ordinary" });
  if (prepared.kind !== "prepared") return prepared;
  const format = requireControlSchema(db);
  const { projectId } = prepared;
  const restore = readBoundary(db, paths.directory, projectId, input.storeSetId, format);
  if (restore !== null) throw new QueueMismatch();
  const secret = Buffer.alloc(KEY_BYTES);
  try {
    return prepared.verify(null, readerFor(db, paths.directory, projectId, null, secret), onReplay);
  } finally {
    secret.fill(0);
  }
}

// Observable path changes are grounds for a hold. The runtime must still
// serialize store replacement with verification and the final claim.
function guardQueue(file: DatabaseObservation) {
  function stamp() {
    const main = lstatSync(file.path, { bigint: true });
    if (!main.isFile() || main.nlink !== 1n || fileIdentity(main) !== file.identity)
      throw new QueueMismatch();
    return main.ctimeNs;
  }
  function sidecar(suffix: string) {
    const stat = lstatSync(file.path + suffix, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1n) throw new QueueMismatch();
    return fileIdentity(stat);
  }
  const main = stamp();
  let wal = file.wal ?? undefined;
  let shm = file.shm ?? undefined;
  return () => {
    const currentWal = sidecar("-wal");
    const currentShm = sidecar("-shm");
    if (
      stamp() !== main ||
      (wal !== undefined && currentWal !== wal) ||
      (shm !== undefined && currentShm !== shm)
    )
      throw new QueueMismatch();
    // SQLite may create its auxiliary files on the first read.
    wal = currentWal;
    shm = currentShm;
  };
}

/**
 * A preflight only. The writer still owns the store-set check, the pre-intent
 * recheck under its lease and the eventual unique nonce insertion.
 */
export async function verifyStoredControlRequest(
  sqlite: SqliteModule,
  bytes: Uint8Array,
  options: StoredControlOptions,
): Promise<ControlCheck> {
  const prepared = prepareControlRequest(bytes, options);
  if (prepared.kind !== "prepared") return prepared;
  try {
    const { configRoot, projectSlug, storeSetId, expectedRestore } = options;
    const expected = expectedRestore === null ? null : Object.freeze({ ...expectedRestore });
    const { projectId } = prepared;
    if (
      process.platform !== "darwin" ||
      typeof configRoot !== "string" ||
      !isAbsolute(configRoot) ||
      typeof projectSlug !== "string" ||
      !isSafeSegment(projectSlug) ||
      typeof storeSetId !== "string" ||
      storeSetId.length === 0
    )
      throw new QueueMismatch();
    const root = join(projectPaths(resolve(configRoot), projectSlug).runtimeDir, "workflow");
    const directory = await observeDirectory(root);
    const paths: InitializationPaths = {
      directory,
      queue: join(root, "queue.sqlite"),
      projection: join(root, "projection.sqlite"),
    };
    const file = await observeDatabase(paths, paths.queue);
    if (file.identity === null || realpathSync.native(file.path) !== paths.queue)
      throw new QueueMismatch();
    const check = guardQueue(file);
    check();
    const result = await withDatabase(sqlite, paths, file, true, (db) => {
      check();
      if (db.location("main") !== paths.queue || db.isTransaction) throw new QueueMismatch();
      return withinTransaction(db, "BEGIN", () => {
        const format = requireControlSchema(db);
        check();
        const restore = readBoundary(db, directory, projectId, storeSetId, format);
        if (
          expected === null
            ? restore !== null
            : !restore ||
              expected.storeSetId !== storeSetId ||
              expected.projectId !== projectId ||
              restore.freshKeyId !== expected.freshKeyId ||
              restore.detectedAt !== expected.detectedAt ||
              restore.phase !== expected.phase
        )
          throw new QueueMismatch();
        const secret = Buffer.alloc(KEY_BYTES);
        try {
          return prepared.verify(restore, readerFor(db, directory, projectId, restore, secret));
        } finally {
          secret.fill(0);
        }
      });
    });
    await checkDatabase(paths, file);
    check();
    return result;
  } catch (error) {
    // A failed store check cannot authorize a refusal write to that store.
    return Object.freeze({
      kind: "held",
      reason: error instanceof QueueMismatch ? "store_set_diverged" : "store_unavailable",
      ...prepared.identity,
    });
  }
}
