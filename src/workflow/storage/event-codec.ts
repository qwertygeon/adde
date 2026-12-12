import { record, entity, exactInteger } from "./event-fields.js";
import {
  cancellationFields,
  isCancellationType,
  type CancellationEvent,
} from "./cancellation-codec.js";
import { parseJsonTokens, type IntegerTokens } from "../strict-json.js";
import {
  canonicalJson,
  NOTION_DRAFT_TITLE,
  notionDraftObjective,
  parseContentHash,
  err,
  ok,
  parseActorRef,
  parseActorSource,
  parseProjectId,
  parseUtcInstant,
  type DomainEvent,
  type ProjectId,
  type Result,
  type WorkflowEventEnvelope,
  type WorkSource,
} from "../domain/index.js";
import {
  boundedEventJson,
  type BoundedEventJsonError,
  type EventLineLimits,
} from "./bounded-event-json.js";

type StoreInitializedEvent = Omit<
  WorkflowEventEnvelope<{ readonly storeSetId: string }>,
  "type" | "workId" | "taskId"
> & { readonly type: "store_set_initialized" };

export type StoredWorkflowEvent =
  | Extract<DomainEvent, { type: "work_created" | "work_planning_started" }>
  | StoreInitializedEvent
  | CancellationEvent;

export type EventCodecError =
  | "invalid_json"
  | "duplicate_json_key"
  | "invalid_envelope"
  | "unsupported_version"
  | "unsupported_event_type"
  | "project_mismatch"
  | "invalid_commit_position"
  | "invalid_payload"
  | "refusal_bytes_exceeded"
  | "invalid_json_value";

const VERSION = 1;
const ENVELOPE_KEYS = [
  "schemaVersion",
  "id",
  "type",
  "occurredAt",
  "projectId",
  "workId",
  "correlationId",
  "causationId",
  "actor",
  "actorSource",
  "commit",
  "payload",
];
const CREATE_KEYS = [
  "workId",
  "projectId",
  "title",
  "objective",
  "source",
  "completionPolicyVersion",
  "correlationId",
];
const ACTOR_KEYS = ["kind", "id", "sid", "surface", "address", "provider", "externalId"];
const COMMIT_KEYS = ["id", "index", "count"];
const SOURCE_KEYS = ["kind", "documentId", "causingTaskId", "receiptId"];

function ordinarySource(
  value: unknown,
): Exclude<WorkSource, { kind: "definition_occurrence" }> | undefined {
  const input = record(value, SOURCE_KEYS);
  if (!input) return;
  const size = Object.keys(input).length;
  const kind = input["kind"];
  if (kind === "cli" && size === 1) return { kind };
  if (kind === "markdown" && size === 2 && typeof input["documentId"] === "string") {
    return { kind, documentId: input["documentId"] };
  }
  if (kind === "notion_submission" && size === 2) {
    const receiptId = input["receiptId"];
    if (typeof receiptId === "string" && parseContentHash(receiptId).ok) return { kind, receiptId };
  }
  if (kind === "spawn" && size === 2) {
    const causingTaskId = entity("task", input["causingTaskId"]);
    if (causingTaskId) return { kind, causingTaskId };
  }
}

type NotionCreation = Extract<DomainEvent, { type: "work_created" }> & {
  readonly payload: { readonly source: Extract<WorkSource, { kind: "notion_submission" }> };
};

export function isNotionCreation(
  event: StoredWorkflowEvent | DomainEvent | undefined,
): event is NotionCreation {
  return (
    event?.type === "work_created" &&
    ordinarySource(event.payload.source)?.kind === "notion_submission"
  );
}

export type EventReadMode = "ordinary" | "with_cancellations" | "with_refusals";

export function validateEvent(
  input: unknown,
  expectedProjectId: ProjectId,
  mode: EventReadMode,
  tokens?: IntegerTokens,
): Result<StoredWorkflowEvent, EventCodecError> {
  const envelope = record(input, ENVELOPE_KEYS);
  const version = envelope?.["schemaVersion"];
  if (!envelope || !exactInteger(input, "schemaVersion", version, tokens)) {
    return err("invalid_envelope");
  }
  if (version !== VERSION) return err("unsupported_version");
  const type = envelope["type"];
  if (
    type !== "work_created" &&
    type !== "work_planning_started" &&
    type !== "store_set_initialized" &&
    ((mode !== "with_cancellations" && mode !== "with_refusals") || !isCancellationType(type))
  ) {
    return err(typeof type === "string" ? "unsupported_event_type" : "invalid_envelope");
  }

  const projectId = envelope["projectId"];
  if (typeof projectId !== "string" || !parseProjectId(projectId).ok) {
    return err("invalid_envelope");
  }
  if (projectId !== expectedProjectId) return err("project_mismatch");
  const id = entity("event", envelope["id"]);
  const workId = entity("work", envelope["workId"]);
  const recordedInstant = envelope["occurredAt"];
  const occurredAt =
    typeof recordedInstant === "string" ? parseUtcInstant(recordedInstant) : undefined;
  const actorSource = parseActorSource(envelope["actorSource"]);
  const correlationId = envelope["correlationId"];
  const causationId = envelope["causationId"];
  if (
    !id ||
    !occurredAt?.ok ||
    (tokens !== undefined && recordedInstant !== occurredAt.value) ||
    !actorSource.ok ||
    typeof correlationId !== "string" ||
    (causationId !== undefined && typeof causationId !== "string")
  ) {
    return err("invalid_envelope");
  }
  const rawActor = envelope["actor"];
  const actorRecord = record(rawActor, ACTOR_KEYS);
  const actor = parseActorRef(actorRecord);
  if (
    rawActor !== undefined &&
    (!actorRecord ||
      !actor.ok ||
      Object.keys(actorRecord).length !== Object.keys(actor.value).length)
  ) {
    return err("invalid_envelope");
  }

  const rawCommit = envelope["commit"];
  const position = record(rawCommit, COMMIT_KEYS);
  const commitId = entity("commit", position?.["id"]);
  const index = position?.["index"];
  const count = position?.["count"];
  if (
    !commitId ||
    !exactInteger(rawCommit, "index", index, tokens) ||
    !exactInteger(rawCommit, "count", count, tokens) ||
    index > count
  ) {
    return err("invalid_commit_position");
  }

  const common = {
    schemaVersion: VERSION,
    id,
    occurredAt: occurredAt.value,
    projectId,
    correlationId,
    ...(causationId === undefined ? {} : { causationId }),
    ...(actor.ok ? { actor: actor.value } : {}),
    actorSource: actorSource.value,
    commit: { id: commitId, index, count },
  };
  const rawPayload = envelope["payload"];
  if (isCancellationType(type)) {
    return cancellationFields(
      type,
      common,
      envelope["workId"],
      rawPayload,
      tokens,
      mode === "with_refusals" ? 4 : undefined,
    );
  }
  if (type === "store_set_initialized") {
    if (envelope["workId"] !== undefined) return err("invalid_envelope");
    if (count !== 1) return err("invalid_commit_position");
    const payload = record(rawPayload, ["storeSetId"]);
    const storeSetId = payload?.["storeSetId"];
    if (typeof storeSetId !== "string" || storeSetId.length === 0) return err("invalid_payload");
    return ok({ ...common, type, payload: { storeSetId } });
  }
  if (!workId) return err("invalid_envelope");
  if (type === "work_planning_started") {
    return record(rawPayload, [])
      ? ok({ ...common, workId, type, payload: {} })
      : err("invalid_payload");
  }

  const payload = record(rawPayload, CREATE_KEYS);
  const source = ordinarySource(payload?.["source"]);
  const policyVersion = payload?.["completionPolicyVersion"];
  if (
    !payload ||
    payload["workId"] !== workId ||
    payload["projectId"] !== projectId ||
    payload["correlationId"] !== correlationId ||
    typeof payload["title"] !== "string" ||
    typeof payload["objective"] !== "string" ||
    !source ||
    (source.kind === "notion_submission" &&
      (count !== 1 ||
        workId !== correlationId ||
        actorSource.value !== "adde_self" ||
        common.actor !== undefined ||
        common.causationId !== undefined ||
        payload["title"] !== NOTION_DRAFT_TITLE ||
        payload["objective"] !== notionDraftObjective(source.receiptId))) ||
    !exactInteger(rawPayload, "completionPolicyVersion", policyVersion, tokens) ||
    policyVersion !== 1
  ) {
    return err("invalid_payload");
  }

  return ok({
    ...common,
    workId,
    type,
    payload: {
      workId,
      projectId,
      title: payload["title"],
      objective: payload["objective"],
      source,
      completionPolicyVersion: policyVersion,
      correlationId,
    },
  });
}

/** Decode one complete line. Error codes carry no input text or field values. */
export function decodeStoredEvent(
  text: string,
  expectedProjectId: ProjectId,
  mode: EventReadMode = "ordinary",
): Result<StoredWorkflowEvent, EventCodecError> {
  const parsed = parseJsonTokens(text);
  if (!parsed) return err("invalid_json");
  const { input, tokens, duplicates } = parsed;
  if (duplicates.all.size > 0) return err("duplicate_json_key");
  const event = validateEvent(input, expectedProjectId, mode, tokens);
  if (event.ok && !canonicalJson(event.value).ok) return err("invalid_json_value");
  return event;
}

/** Validate and serialize one value without invoking input accessors or toJSON methods. */
export function encodeStoredEvent(
  input: unknown,
  expectedProjectId: ProjectId,
  limits?: EventLineLimits,
): Result<
  { readonly event: StoredWorkflowEvent; readonly line: string; readonly byteLength: number },
  EventCodecError | BoundedEventJsonError
> {
  const event = validateEvent(input, expectedProjectId, "ordinary");
  if (!event.ok) return event;
  if (limits !== undefined) {
    const encoded = boundedEventJson(event.value, limits);
    return encoded.ok ? ok({ event: event.value, ...encoded.value }) : encoded;
  }
  const encoded = canonicalJson(event.value);
  if (!encoded.ok) return err("invalid_json_value");
  return ok({
    event: event.value,
    line: encoded.value,
    byteLength: Buffer.byteLength(encoded.value, "utf8") + 1,
  });
}
