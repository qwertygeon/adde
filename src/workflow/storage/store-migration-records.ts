import type { DatabaseSync } from "node:sqlite";
import { parseUtcInstant, type ProjectId } from "../domain/index.js";
import { fail } from "./store-files.js";
import { isMigrationBackupName, type MigrationBackup } from "./store-migration-backup.js";
import { statement, type InitializationDbRole } from "./store-schema.js";

export interface MigrationRecord {
  readonly role: InitializationDbRole;
  readonly projectId: ProjectId;
  readonly storeSetId: string | null;
  readonly backup: MigrationBackup;
  readonly migratedAt: string;
  readonly status: "planned" | "applied";
}

interface MigrationScope {
  readonly projectId: ProjectId;
  readonly maxSegmentBytes: number;
}

function readLedger(
  db: DatabaseSync,
  role: InitializationDbRole,
  input: MigrationScope,
  format: 2 | 3,
) {
  // These four fields are ASCII. A v2 projection can store them in UTF-8 or UTF-16.
  // Preserve the store-set ID's existing byte budget independently of that encoding.
  const rows = statement(
    db,
    `SELECT CASE WHEN role IN ('queue','projection') THEN role END AS role, from_version, to_version,
       CASE WHEN octet_length(project_id) = ? * ascii_bytes THEN project_id END AS project_id,
       CASE WHEN length(CAST(store_set_id AS BLOB)) <= ? THEN store_set_id
         WHEN store_set_id IS NOT NULL THEN 1 END AS store_set_id,
       CASE WHEN octet_length(backup_name) <= 64 * ascii_bytes
         AND instr(backup_name,char(0)) = 0 THEN backup_name END AS backup_name,
       CASE WHEN octet_length(backup_sha256) = 64 * ascii_bytes THEN backup_sha256 END AS backup_sha256,
       CASE WHEN octet_length(migrated_at) = 24 * ascii_bytes THEN migrated_at END AS migrated_at,
       CASE WHEN status IN ('planned','applied') THEN status END AS status
     FROM main.schema_migrations CROSS JOIN (SELECT octet_length('A') AS ascii_bytes) LIMIT 4`,
  ).all(input.projectId.length, input.maxSegmentBytes);
  const result: Record<InitializationDbRole | "control", MigrationRecord | null> = {
    queue: null,
    projection: null,
    control: null,
  };
  for (const row of rows) {
    const migrationRole = row["role"];
    if (migrationRole !== "queue" && migrationRole !== "projection") fail("migration_failed");
    const control =
      format === 3 && role === "queue" && migrationRole === "queue" && row["from_version"] === 2n;
    const slot = control ? "control" : migrationRole;
    const storeSetId = row["store_set_id"];
    const name = row["backup_name"];
    const sha256 = row["backup_sha256"];
    const migratedAt = row["migrated_at"];
    const status = row["status"];
    if (
      result[slot] !== null ||
      (role === "projection" && migrationRole !== role) ||
      row["from_version"] !== (control ? 2n : 1n) ||
      row["to_version"] !== (control ? 3n : 2n) ||
      row["project_id"] !== input.projectId ||
      (storeSetId !== null && (typeof storeSetId !== "string" || storeSetId.length === 0)) ||
      typeof name !== "string" ||
      !isMigrationBackupName(name, migrationRole) ||
      typeof sha256 !== "string" ||
      sha256.length !== 64 ||
      !/^[0-9a-f]+$/.test(sha256) ||
      typeof migratedAt !== "string" ||
      !parseUtcInstant(migratedAt).ok ||
      (status !== "applied" &&
        (status !== "planned" || role !== "queue" || (!control && migrationRole !== "projection")))
    ) {
      fail("migration_failed");
    }
    result[slot] = {
      role: migrationRole,
      projectId: input.projectId,
      storeSetId,
      backup: { name, sha256 },
      migratedAt,
      status,
    };
  }
  if (role === "queue" && result.projection && !result.queue) fail("migration_failed");
  return result;
}

export function readMigrations(
  db: DatabaseSync,
  role: InitializationDbRole,
  input: MigrationScope,
) {
  const { queue, projection } = readLedger(db, role, input, 2);
  return { queue, projection };
}

/** Format 3 may be fresh. An upgraded queue must retain every earlier proof. */
export function readControlMigrations(
  db: DatabaseSync,
  projectId: ProjectId,
  storeSetId: string,
  access: "work" | "migration" = "work",
) {
  const records = readLedger(
    db,
    "queue",
    { projectId, maxSegmentBytes: Buffer.byteLength(storeSetId) },
    3,
  );
  if (
    (records.queue && !records.control) ||
    (records.control && records.control.storeSetId !== storeSetId)
  )
    fail("migration_failed");
  for (const record of Object.values(records)) {
    if (
      record &&
      ((record.status !== "applied" && !(record === records.control && access === "migration")) ||
        (record.storeSetId !== null && record.storeSetId !== storeSetId))
    )
      fail("migration_failed");
  }
  return records;
}
