import { err, ok, type ProjectId, type Result } from "../domain/index.js";
import type { SqliteModule } from "../sqlite.js";
import {
  completionResponse,
  refusalResponse,
  type CompletionResponse,
  type RefusalResponse,
} from "./cancellation-history.js";
import { readSubmission } from "./control-claim.js";
import { controlDigest, writeControlDigest, type DeliveryState } from "./control-receipts.js";
import { responseFile, type ResponseFileError } from "./control-response-file.js";
import { fail, type StoreInitializationError } from "./store-files.js";
import { recoverWorkStore } from "./work-store.js";
import { queueWrite, requireQueue, type WorkBoundary } from "./work-intent.js";
import {
  withPublication,
  type CancellationStoreOptions,
  type ControlHoldError,
  type WorkSession,
} from "./work-store-session.js";

interface DeliveryBinding {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  readonly submissionId: string;
  readonly responseEventId: string;
}

/** Supplied by the daemon's trusted adapter. IDs alone do not grant access. */
export type ConfirmDelivery = (binding: DeliveryBinding) => boolean;
type Response = CompletionResponse | RefusalResponse;
type DeliveryError =
  | StoreInitializationError
  | ResponseFileError
  | "control_queue_required"
  | "response_cleanup_pending";
type Outcome<T> = Result<T | null, DeliveryError>;

interface Delivery {
  readonly state: DeliveryState;
  readonly boundEventId: string;
  readonly binding: DeliveryBinding;
  readonly response: Response;
}

function permitted(confirm: ConfirmDelivery, binding: DeliveryBinding): boolean {
  try {
    return confirm(binding) === true;
  } catch {
    return false;
  }
}

// A missing submission and a waiting acceptance without a completion have no response.
async function resolve(store: WorkSession, submissionId: string) {
  const submission = await readSubmission(store, submissionId);
  if (!submission) return null;
  const { event, delivery: state } = submission;
  const { projectId, storeSetId } = store.base;
  let response: Response;
  if (event.type === "control_request_refused") {
    response = refusalResponse(projectId, event);
  } else {
    const completion = store.history.cancellations.accepted.get(event.id)?.completion;
    if (!completion) {
      if (state !== "waiting") fail("store_set_diverged");
      return null;
    }
    response = completionResponse(projectId, event.payload.requestId, completion);
  }
  return {
    state,
    response,
    boundEventId: event.id,
    binding: Object.freeze({
      projectId,
      storeSetId,
      submissionId,
      responseEventId: response.eventId,
    }),
  };
}

async function file(
  store: WorkSession,
  delivery: Delivery,
  action: "publish" | "verify" | "remove",
  base = store.base,
) {
  return responseFile(
    { root: store.paths.directory, vaultRoot: store.options.vaultRoot, ...delivery.binding },
    Buffer.from(JSON.stringify(delivery.response)),
    action,
    async () => {
      await store.check();
      requireQueue(store.queue, base, null);
    },
  );
}

function transition(
  store: WorkSession,
  delivery: Delivery,
  next: "published" | "collected",
): WorkBoundary {
  const { queue, base, history } = store;
  const prior = next === "published" ? "waiting" : "published";
  return queueWrite(queue, base, null, () => {
    const update = queue
      .prepare(
        "UPDATE main.control_submissions SET delivery=? WHERE submission_id=? AND event_id=? AND delivery=?",
      )
      .run(next, delivery.binding.submissionId, delivery.boundEventId, prior);
    if (update.changes !== 1) fail("store_set_diverged");
    const digest = controlDigest(queue, history);
    if (!digest) fail("store_set_diverged");
    writeControlDigest(queue, digest);
    return { ...base, controlSha256: digest };
  });
}

/**
 * Explicit startup for an initialized control store. Ordinary Work recovery runs first.
 * Only a durable client acknowledgement permits file removal. A missing name alone
 * never marks either a waiting or a published response as collected.
 */
export async function startCancellationStore(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
): Promise<Result<{ readonly checked: number }, DeliveryError | ControlHoldError>> {
  const scope = { ...options, writeLimits: { ...options.writeLimits } };
  const recovered = await recoverWorkStore(sqlite, scope);
  if (!recovered.ok) return recovered;
  return withPublication<{ readonly checked: number }, DeliveryError>(
    sqlite,
    scope,
    "read",
    async (store) => {
      if (store.base.queueFormat === undefined) return err("control_queue_required");
      await store.check();
      requireQueue(store.queue, store.base, null);
      // The validated history bounds the row count. Do not scan for orphaned files
      // or take a list of submission IDs from a caller.
      const rows = store.queue
        .prepare(
          "SELECT submission_id FROM main.control_submissions WHERE delivery='collected' ORDER BY submission_id",
        )
        .all();
      let pending = false;
      try {
        for (const row of rows) {
          const id = row["submission_id"];
          if (typeof id !== "string") fail("store_set_diverged");
          const delivery = await resolve(store, id);
          if (delivery?.state !== "collected") fail("store_set_diverged");
          const cleaned = await remove(store, delivery, store.base);
          if (!cleaned.ok) pending = true;
        }
        await store.check();
        requireQueue(store.queue, store.base, null);
      } catch (cause) {
        // A later store failure must not hide an earlier incomplete cleanup.
        if (pending) console.warn("workflow_response_cleanup_pending");
        throw cause;
      }
      return pending ? err("response_cleanup_pending") : ok({ checked: rows.length });
    },
  );
}

async function remove(
  store: WorkSession,
  delivery: Delivery,
  base: WorkBoundary,
): Promise<Outcome<"collected">> {
  const removed = await file(store, delivery, "remove", base);
  return removed.ok ? ok("collected") : err("response_cleanup_pending");
}

async function withDelivery<T>(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  submissionId: string,
  mode: "read" | "write",
  action: (store: WorkSession, delivery: Delivery) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  return withPublication<T | null, DeliveryError>(sqlite, options, mode, async (store) => {
    if (store.base.queueFormat === undefined) return err("control_queue_required");
    const delivery = await resolve(store, submissionId);
    if (!delivery) return ok(null);
    return action(store, delivery);
  });
}

/** Internal daemon recovery for a known submission. Neither settles a Work nor acknowledges receipt. */
export function publishCancellationResponse(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  submissionId: string,
): Promise<Outcome<"published" | "collected">> {
  return withDelivery(sqlite, options, submissionId, "write", async (store, delivery) => {
    if (delivery.state === "collected") return remove(store, delivery, store.base);
    const pending = delivery.state === "waiting";
    const ready = await file(store, delivery, pending ? "publish" : "verify");
    if (!ready.ok) return ready;
    await store.check();
    if (pending) transition(store, delivery, "published");
    else requireQueue(store.queue, store.base, null);
    return ok("published" as const);
  });
}

/** A temporary response belongs to its submission, independently of history read access. */
export function readCancellationResponse(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  submissionId: string,
  canRead: ConfirmDelivery,
): Promise<Outcome<Response>> {
  return withDelivery(sqlite, options, submissionId, "read", async (store, delivery) => {
    if (delivery.state !== "published" || !permitted(canRead, delivery.binding)) return ok(null);
    const ready = await file(store, delivery, "verify");
    if (!ready.ok) return ready;
    await store.check();
    requireQueue(store.queue, store.base, null);
    return ok(delivery.response);
  });
}

/** The adapter must confirm this client's receipt of this specific response, not just the claim. */
export function collectCancellationResponse(
  sqlite: SqliteModule,
  options: CancellationStoreOptions,
  submissionId: string,
  receivedEventId: string,
  confirmReceipt: ConfirmDelivery,
): Promise<Outcome<"collected">> {
  return withDelivery(sqlite, options, submissionId, "write", async (store, delivery) => {
    if (
      delivery.state === "waiting" ||
      receivedEventId !== delivery.binding.responseEventId ||
      !permitted(confirmReceipt, delivery.binding)
    )
      return ok(null);
    if (delivery.state === "collected") return remove(store, delivery, store.base);
    const ready = await file(store, delivery, "verify");
    if (!ready.ok) return ready;
    await store.check();
    // Commit the no-redelivery decision before unlinking. Lost commit responses require a re-read.
    const confirmed = transition(store, delivery, "collected");
    return remove(store, delivery, confirmed);
  });
}
