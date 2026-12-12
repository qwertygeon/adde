import type { DatabaseSync } from "node:sqlite";
import { err, ok, type Result } from "../domain/index.js";
import { isNotionCreation } from "./event-codec.js";
import type { CancellationSnapshot } from "./cancellation-history.js";
import type { SqliteModule } from "../sqlite.js";
import {
  withEventLogWriter,
  type EventLogAnchor,
  type EventLogFileIo,
  type EventLogWriter,
} from "./event-log-file.js";
import {
  checkDatabase,
  fail,
  inspectDatabase,
  observePaths,
  observeDatabase,
  run,
  value,
  withDatabase,
  type DatabaseFile,
  type InitializationPaths,
  type StoreInitializationError,
  type StoreInitializationOptions,
} from "./store-files.js";
import {
  resumeInitializationUnderLease,
  verifyAnchor,
  verifyUnchangedLog,
} from "./store-initialization.js";
import {
  configureInitializationDb,
  configureDurability,
  one,
  schemaVersion,
  withinTransaction,
} from "./store-schema.js";
import {
  upgradeQueue,
  verifyUpgradedQueue,
  guardMigrationFiles,
  type QueueUpgrade,
} from "./control-migration.js";
import {
  CONTROL_QUEUE_VERSION,
  REFUSAL_QUEUE_VERSION,
  type ControlFormat,
} from "./control-schema.js";
import { workQueueInfo } from "./work-queue.js";
import { requireCurrentStores } from "./store-migration.js";
import { verifiedControlDigest } from "./control-receipts.js";
import { verifyNotionReceipts } from "./work-receipts.js";
import { readQueueHistory, type WorkHistory } from "./work-history.js";
import {
  holdWorkIntent,
  pendingWork,
  readBoundary,
  readHistoryBoundary,
  requireQueue,
  resolveWorkIntent,
  verifyBoundary,
  type WorkBoundary,
  type WorkIntent,
} from "./work-intent.js";
import { projectHistory, projectionPosition } from "./work-projection.js";

export type WorkStoreOptions = StoreInitializationOptions & {
  readonly storeSetId: string;
  readonly setOperation: "clear" | "incomplete";
};

/** A response must remain readable when the size allowed for new records changes. */
export type CancellationStoreOptions = WorkStoreOptions & { readonly maxReadSegmentBytes: number };

export type ControlHoldError = "log_write_hold_unconfirmed" | "log_flush_hold_unconfirmed";
export type ControlStoreError =
  StoreInitializationError | ControlHoldError | "control_queue_required";

export interface WorkSession {
  readonly paths: InitializationPaths;
  readonly options: WorkStoreOptions;
  readonly queue: DatabaseSync;
  readonly base: WorkBoundary;
  readonly prefix: Buffer;
  readonly history: WorkHistory;
  readonly pending: ReturnType<typeof pendingWork>;
  readonly check: () => Promise<void>;
  readonly publish: (
    intent: WorkIntent | null,
    next: WorkHistory,
  ) => Promise<Result<Publication, ControlHoldError>>;
}

interface Publication {
  readonly kind: "ready" | "completed" | "discarded";
  readonly history: WorkHistory;
  readonly anchor: EventLogAnchor;
}

interface Context {
  readonly sqlite: SqliteModule;
  readonly options: WorkStoreOptions;
  readonly paths: InitializationPaths;
  readonly writer: EventLogWriter;
  readonly queue: DatabaseFile;
  readonly projection: DatabaseFile;
}

async function startStore(context: Context): Promise<void> {
  const { sqlite, options, paths, writer, queue, projection } = context;
  if (!queue.identity) fail("store_not_initialized");
  const initial = await withDatabase(sqlite, paths, queue, true, (db) => {
    const { version } = workQueueInfo(db, options);
    if (version === 3 || version === 4) return false;
    if (version !== 2) return true;
    const meta = one(db, "SELECT last_append_end AS end FROM main.queue_meta");
    return (
      !meta ||
      meta["end"] === 0n ||
      Boolean(db.prepare("SELECT 1 FROM main.schema_migrations WHERE status='planned'").get())
    );
  });
  const legacyProjection =
    projection.identity !== null &&
    (await withDatabase(
      sqlite,
      paths,
      projection,
      true,
      (db) => schemaVersion(db, "projection") === 1,
    ));
  if (initial || legacyProjection) {
    await resumeInitializationUnderLease(
      sqlite,
      options,
      paths,
      queue,
      writer,
      options.storeSetId,
      true,
    );
  }
}

async function session<T>(
  context: Context,
  mode: "startup" | "write" | "read" | "upgrade" | "confirm",
  action: (store: WorkSession) => Promise<T>,
  target?: ControlFormat,
): Promise<T> {
  const { sqlite, paths, writer, queue, options } = context;
  if (mode === "startup") await startStore(context);
  if (queue.identity === null) fail("store_not_initialized");
  const projection =
    mode === "startup" ? await inspectDatabase(paths, paths.projection) : context.projection;
  const migrating = mode === "upgrade" || mode === "confirm";
  const migrationFiles = migrating
    ? guardMigrationFiles(
        paths,
        await observeDatabase(paths, paths.queue),
        await observeDatabase(paths, paths.projection),
      )
    : undefined;
  const controlQueue = migrating ? "migration" : "work";
  const control = await requireCurrentStores({
    controlQueue,
    ...(migrationFiles && { beforeClose: migrationFiles }),
    sqlite,
    paths,
    queue,
    projection,
    projectId: options.projectId,
    storeSetId: options.storeSetId,
    maxSegmentBytes: options.maxReadSegmentBytes ?? options.maxSegmentBytes,
  });
  if (migrating) {
    const format = control?.format ?? 2;
    if (
      !target ||
      (format !== target &&
        (mode === "confirm" || format !== target - 1 || control?.status === "planned"))
    )
      fail("migration_failed");
  }
  const checkFiles =
    migrationFiles ??
    (control ? guardMigrationFiles(paths, await observeDatabase(paths, paths.queue)) : undefined);
  const log = value(await writer.inspectFirstSegment());
  if (!log) fail("store_set_diverged");
  const readOnly =
    mode === "read" ||
    (mode === "upgrade" && control?.format === target) ||
    (mode === "confirm" && control?.status !== "planned");
  await checkFiles?.();
  return withDatabase(
    sqlite,
    paths,
    queue,
    readOnly,
    async (db, checkQueue) => {
      const { base, prefix, history, pending } = withinTransaction(db, "BEGIN", () => {
        const base = readBoundary(db, options, controlQueue);
        if (base.queueFormat !== control?.format) fail("store_set_diverged");
        const prefix = log.bytes.subarray(0, base.anchor.end);
        verifyAnchor(prefix, log.identity, base.anchor);
        const history = readQueueHistory(prefix, base);
        if (base.queueFormat !== undefined) verifiedControlDigest(db, history);
        verifyBoundary(base, history);
        verifyNotionReceipts(db, history);
        const pending = pendingWork(db, base, prefix, history, options);
        const tail = log.bytes.subarray(prefix.length);
        if (!tail.equals(pending?.intent.bytes.subarray(0, tail.length) ?? Buffer.alloc(0))) {
          fail("store_set_diverged");
        }
        if (mode !== "startup" && pending) fail("pending_commit");
        return { base, prefix, history, pending };
      });
      const visible =
        pending && log.bytes.length === prefix.length + pending.intent.bytes.length
          ? pending.history
          : history;
      const position =
        projection.identity === null
          ? -1
          : await withDatabase(
              sqlite,
              paths,
              projection,
              true,
              (db) => projectionPosition(db, visible),
              checkFiles,
            );
      if (mode !== "startup" && position !== base.position) fail("startup_required");
      const check = async () => {
        await checkFiles?.();
        await checkQueue();
        await checkDatabase(paths, projection);
        await verifyUnchangedLog(writer, log);
      };
      await check();
      if (!readOnly && !migrating) {
        if (base.queueFormat !== undefined) configureDurability(db, "queue");
        else configureInitializationDb(db, "queue");
      }
      return action({
        paths,
        options,
        queue: db,
        base,
        prefix,
        history,
        pending,
        check,
        publish: async (intent, next) => {
          if (readOnly || migrating) fail("invalid_work_state");
          await check();
          requireQueue(db, base, intent);
          let kind: Publication["kind"] = "ready";
          let anchor = base.anchor;
          if (intent) {
            const last = next.events.at(-1);
            const notion = isNotionCreation(last);
            const controlQueue = base.queueFormat !== undefined || notion ? db : undefined;
            const result =
              mode === "startup"
                ? await writer.recoverOrdinaryCommit(intent.bytes, base.anchor, controlQueue)
                : await writer.appendPrepared(intent.bytes, base.anchor, controlQueue);
            if (!result.ok) {
              const failure =
                result.error === "sync_failed"
                  ? "log_unflushable"
                  : result.error === "append_uncertain"
                    ? "log_io_uncertain"
                    : null;
              if (!failure)
                fail(result.error === "base_mismatch" ? "store_set_diverged" : result.error);
              try {
                await checkFiles?.();
                await checkQueue();
                value(await writer.checkScope());
                holdWorkIntent(db, intent, failure);
              } catch {
                if (!intent.claim && !intent.settlement) {
                  // Preserve the existing ordinary Work error contract on both queue versions.
                  console.warn("workflow_work_log_hold_failed");
                  fail(failure);
                }
                // A lost COMMIT response and an unrecorded hold are indistinguishable here.
                // Stop admission. Explicit startup must consult the durable intent and reflush.
                return err(
                  failure === "log_unflushable"
                    ? "log_flush_hold_unconfirmed"
                    : "log_write_hold_unconfirmed",
                );
              }
              fail(failure);
            }
            const observation = result.value;
            kind = "kind" in observation ? observation.kind : "completed";
            anchor = "anchor" in observation ? observation.anchor : observation;
          }
          const applied = intent !== null && kind === "completed";
          const confirmed = applied ? next : history;
          const bytes = applied ? Buffer.concat([prefix, intent.bytes]) : prefix;
          verifyAnchor(bytes, log.identity, anchor);
          const verify = async () => {
            await checkFiles?.();
            await checkQueue();
            await verifyUnchangedLog(writer, { bytes, identity: log.identity });
            requireQueue(db, base, intent);
          };
          await verify();
          await withDatabase(sqlite, paths, projection, false, async (target, checkProjection) => {
            configureInitializationDb(target, "projection");
            await checkProjection();
            await verify();
            projectHistory(target, confirmed);
            await verify();
            await checkProjection();
            if (projectionPosition(target, confirmed) !== confirmed.events.length - 1)
              fail("store_set_diverged");
            if (intent)
              resolveWorkIntent(db, intent, applied ? { history: confirmed, anchor } : null);
          });
          return ok({ kind, history: confirmed, anchor });
        },
      });
    },
    checkFiles,
  );
}

function withLogLease<T>(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  action: (context: Omit<Context, "projection">) => Promise<T>,
  io?: EventLogFileIo,
): Promise<Result<T, StoreInitializationError>> {
  return run(async () => {
    const options = { ...input };
    if (options.setOperation !== "clear") fail("set_operation_pending");
    const paths = await observePaths(options);
    return value(
      await withEventLogWriter(
        options,
        async (writer) => {
          const queue = await inspectDatabase(paths, paths.queue);
          return action({ sqlite, options, paths, writer, queue });
        },
        io,
      ),
    );
  }, "invalid_work_state");
}

function withWorkLease<T>(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  action: (context: Context) => Promise<T>,
  io?: EventLogFileIo,
): Promise<Result<T, StoreInitializationError>> {
  return withLogLease(
    sqlite,
    input,
    async (context) => {
      const projection = await inspectDatabase(context.paths, context.paths.projection);
      return action({ ...context, projection });
    },
    io,
  );
}

/** For an authorized history reader. Never repair a later submission during a lookup. */
export async function confirmedCancellationLog(
  sqlite: SqliteModule,
  input: CancellationStoreOptions,
): Promise<CancellationSnapshot> {
  return value(
    await withLogLease(sqlite, input, async ({ options, paths, queue, writer }) => {
      if (queue.identity === null) fail("store_not_initialized");
      const guard = guardMigrationFiles(paths, await observeDatabase(paths, paths.queue));
      await guard();
      return withDatabase(
        sqlite,
        paths,
        queue,
        true,
        async (db, check) => {
          const boundary = readHistoryBoundary(db, options);
          const log = value(await writer.inspectPrefix(boundary.anchor.end));
          if (!log) fail("store_set_diverged");
          await guard();
          await check();
          value(await writer.checkScope());
          const latest = readHistoryBoundary(db, options);
          if (JSON.stringify(boundary) !== JSON.stringify(latest)) fail("store_set_diverged");
          return { boundary, prefix: log.bytes, identity: log.identity };
        },
        guard,
      );
    }),
  );
}

/** The writer lease covers the whole consistency check, including the final queue transaction. */
export function withWorkStore<T>(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  mode: "startup" | "write" | "read",
  action: (store: WorkSession) => Promise<T>,
  io?: EventLogFileIo,
): Promise<Result<T, StoreInitializationError>> {
  return withWorkLease(sqlite, input, (context) => session(context, mode, action), io);
}

/** Preserve publication failures across close errors and surface a failed final store check. */
export async function withPublication<T, E extends string>(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  mode: "read" | "write" | "startup",
  action: (store: WorkSession) => Promise<Result<T, E>>,
  io?: EventLogFileIo,
): Promise<Result<T, StoreInitializationError | E>> {
  let primary: E | undefined;
  const result = await withWorkStore(
    sqlite,
    options,
    mode,
    async (store) => {
      const outcome = await action(store);
      if (!outcome.ok && outcome.error !== "control_queue_required") primary = outcome.error;
      return outcome;
    },
    io,
  );
  if (result.ok) return result.value;
  if (primary === undefined) return result;
  // Cleanup remains pending, but an invalid store must stop the next delivery attempt.
  if (
    primary === "response_cleanup_pending" &&
    result.error !== "sqlite_close_failed" &&
    result.error !== "writer_close_failed"
  ) {
    console.warn("workflow_response_cleanup_pending");
    return result;
  }
  const code =
    primary === "log_write_hold_unconfirmed" || primary === "log_flush_hold_unconfirmed"
      ? "workflow_control_hold_final_check_failed"
      : "workflow_response_final_check_failed";
  console.warn(code, result.error);
  return err(primary);
}

/** Control admission and failure codes stay out of the ordinary Work interface. */
export async function withControlStore<T>(
  sqlite: SqliteModule,
  options: WorkStoreOptions,
  mode: "read" | "write",
  action: (store: WorkSession) => Promise<Result<T, ControlHoldError>>,
  io?: EventLogFileIo,
): Promise<Result<T, ControlStoreError>> {
  return withPublication<T, ControlHoldError | "control_queue_required">(
    sqlite,
    options,
    mode,
    async (store) => {
      if (store.base.queueFormat === undefined) return err("control_queue_required");
      return action(store);
    },
    io,
  );
}

/** Reopen the upgraded queue under the same writer lease before activation. */
function migrateControlQueue(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  target: ControlFormat,
  io?: EventLogFileIo,
): Promise<Result<QueueUpgrade, StoreInitializationError>> {
  return withWorkLease(
    sqlite,
    input,
    async (context) => {
      const expected = await session(
        context,
        "upgrade",
        (store) => upgradeQueue(context, store, target),
        target,
      );
      return session(
        context,
        "confirm",
        (store) => verifyUpgradedQueue(context, store, expected),
        target,
      );
    },
    io,
  );
}

export function upgradeControlQueue(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  io?: EventLogFileIo,
) {
  return migrateControlQueue(sqlite, input, CONTROL_QUEUE_VERSION, io);
}

export function upgradeRefusalQueue(
  sqlite: SqliteModule,
  input: WorkStoreOptions,
  io?: EventLogFileIo,
) {
  return migrateControlQueue(sqlite, input, REFUSAL_QUEUE_VERSION, io);
}
