import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { errCode } from "../../shared/errors.js";
import type { SqliteModule } from "../sqlite.js";
import {
  checkDatabase,
  createDatabase,
  fail,
  inspectDatabase,
  withDatabase,
  type DatabaseFile,
  type InitializationPaths,
} from "./store-files.js";
import type { InitializationDbRole } from "./store-schema.js";
import {
  checkDirectory,
  fileIdentity,
  GUARDED_OPEN,
  namedRegularFile,
  observeDirectory,
  type PhysicalDirectory,
} from "./store-writer-lease.js";

const BACKUP_NAME = /^migration-(queue|projection)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SIDECARS = ["-wal", "-shm", "-journal"];

export interface MigrationBackup {
  readonly name: string;
  readonly sha256: string;
}

interface BackupLocation {
  readonly paths: InitializationPaths;
  readonly file: DatabaseFile;
  check(): Promise<void>;
}

export function isMigrationBackupName(name: string, role: InitializationDbRole): boolean {
  const match = BACKUP_NAME.exec(name);
  return match?.[0] === name && match[1] === role;
}

async function checkPrivateDirectory(root: PhysicalDirectory, directory: PhysicalDirectory) {
  await checkDirectory(root);
  const stat = await lstat(directory.path, { bigint: true });
  const parent = await lstat(root.path, { bigint: true });
  if (
    !stat.isDirectory() ||
    fileIdentity(stat) !== directory.identity ||
    fileIdentity(parent) !== root.identity ||
    stat.dev !== parent.dev ||
    (stat.mode & 0o7777n) !== 0o700n ||
    stat.uid !== BigInt(process.getuid?.() ?? -1)
  ) {
    fail("migration_failed");
  }
}

async function checkNoSidecars(path: string) {
  for (const suffix of SIDECARS) {
    try {
      await lstat(path + suffix);
    } catch (cause) {
      if (errCode(cause) === "ENOENT") continue;
      throw cause;
    }
    fail("migration_failed");
  }
}

async function backupLocation(
  root: PhysicalDirectory,
  name: string,
  role: InitializationDbRole,
  create: boolean,
): Promise<BackupLocation> {
  if (!isMigrationBackupName(name, role)) fail("migration_failed");
  await checkDirectory(root);
  const path = join(root.path, name);
  if (create) await mkdir(path, { mode: 0o700 });
  const directory = await observeDirectory(path);
  await checkPrivateDirectory(root, directory);
  const absolute = join(directory.path, "snapshot.sqlite");
  const paths = { directory, queue: absolute, projection: absolute };
  const file = create
    ? await createDatabase(paths, absolute)
    : await inspectDatabase(paths, absolute);
  if (file.identity === null) fail("migration_failed");
  return {
    paths,
    file,
    async check() {
      await checkPrivateDirectory(root, directory);
      await checkDatabase(paths, file);
      await checkNoSidecars(absolute);
    },
  };
}

async function syncDirectory(directory: PhysicalDirectory): Promise<void> {
  await checkDirectory(directory);
  const handle = await open(
    directory.path,
    constants.O_RDONLY | constants.O_DIRECTORY | GUARDED_OPEN,
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isDirectory() || fileIdentity(stat) !== directory.identity) fail("migration_failed");
    await handle.sync();
    await checkDirectory(directory);
  } finally {
    await handle.close();
  }
}

async function verifyBackup<T>(
  sqlite: SqliteModule,
  location: BackupLocation,
  read: (db: DatabaseSync) => T,
  options: { syncParent: PhysicalDirectory } | { expectedHash: string },
): Promise<{ sha256: string; state: T; check: () => Promise<void> }> {
  const { paths, file } = location;
  await location.check();
  const handle = await open(file.path, constants.O_RDONLY | GUARDED_OPEN);
  try {
    const original = await namedRegularFile(file.path, handle);
    const parent = await lstat(paths.directory.path, { bigint: true });
    if (
      fileIdentity(original) !== file.identity ||
      original.dev !== parent.dev ||
      original.size === 0n ||
      (original.mode & 0o7777n) !== 0o600n ||
      original.uid !== BigInt(process.getuid?.() ?? -1)
    ) {
      fail("migration_failed");
    }
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
    const sha256 = hash.digest("hex");
    if ("expectedHash" in options && sha256 !== options.expectedHash) fail("migration_failed");
    const state = await withDatabase(sqlite, paths, file, true, (db) => {
      if (db.prepare("PRAGMA journal_mode").get()?.["journal_mode"] !== "delete") {
        fail("migration_failed");
      }
      return read(db);
    });
    if ("syncParent" in options) {
      await handle.sync();
      await syncDirectory(paths.directory);
      await syncDirectory(options.syncParent);
    }
    const check = async () => {
      await location.check();
      const stat = await lstat(file.path, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        fileIdentity(stat) !== file.identity ||
        stat.size !== original.size ||
        stat.mode !== original.mode ||
        stat.uid !== original.uid ||
        stat.mtimeNs !== original.mtimeNs ||
        stat.ctimeNs !== original.ctimeNs
      ) {
        fail("migration_failed");
      }
    };
    await check();
    return { sha256, state, check };
  } finally {
    await handle.close();
  }
}

export interface BackupSnapshot<T> {
  readonly backup: MigrationBackup;
  readonly state: T;
  check(): Promise<void>;
}

export async function createMigrationBackup<T>(
  sqlite: SqliteModule,
  paths: InitializationPaths,
  file: DatabaseFile,
  role: InitializationDbRole,
  check: () => Promise<void>,
  read: (db: DatabaseSync) => T,
): Promise<BackupSnapshot<T>> {
  if (file.identity === null) fail("migration_failed");
  const name = `migration-${role}-${randomUUID()}`;
  await check();
  const location = await backupLocation(paths.directory, name, role, true);
  await withDatabase(sqlite, paths, file, true, async (db) => {
    await location.check();
    await check();
    db.prepare("VACUUM INTO ?").run(location.file.path);
  });
  const snapshot = await verifyBackup(sqlite, location, read, { syncParent: paths.directory });
  return {
    backup: { name, sha256: snapshot.sha256 },
    state: snapshot.state,
    check: snapshot.check,
  };
}

export async function reopenMigrationBackup<T>(
  sqlite: SqliteModule,
  root: PhysicalDirectory,
  role: InitializationDbRole,
  backup: MigrationBackup,
  read: (db: DatabaseSync) => T,
): Promise<BackupSnapshot<T>> {
  const location = await backupLocation(root, backup.name, role, false);
  const snapshot = await verifyBackup(sqlite, location, read, { expectedHash: backup.sha256 });
  return { backup, state: snapshot.state, check: snapshot.check };
}
