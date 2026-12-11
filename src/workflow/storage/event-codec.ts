import { types } from "node:util";
import {
  canonicalJson,
  err,
  ok,
  parseActorRef,
  parseActorSource,
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type DomainEvent,
  type EntityIdKind,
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
  Extract<DomainEvent, { type: "work_created" | "work_planning_started" }> | StoreInitializedEvent;

export type EventCodecError =
  | "invalid_json"
  | "duplicate_json_key"
  | "invalid_envelope"
  | "unsupported_version"
  | "unsupported_event_type"
  | "project_mismatch"
  | "invalid_commit_position"
  | "invalid_payload"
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
const SOURCE_KEYS = ["kind", "documentId", "causingTaskId"];

/** Copy only own enumerable data fields before reading an arbitrary in-process input. */
function record(value: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value)) return;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const data = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) return;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return;
    const member: unknown = descriptor.value;
    if (member === undefined) return;
    data[key] = member;
  }
  return data;
}

function entity<K extends EntityIdKind>(kind: K, value: unknown) {
  if (typeof value !== "string") return undefined;
  const parsed = parseEntityId(kind, value);
  return parsed.ok ? parsed.value : undefined;
}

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
  if (kind === "spawn" && size === 2) {
    const causingTaskId = entity("task", input["causingTaskId"]);
    if (causingTaskId) return { kind, causingTaskId };
  }
}

type IntegerTokens = WeakMap<object, Set<string>>;

function exactPositiveInteger(
  owner: unknown,
  key: string,
  value: unknown,
  tokens: IntegerTokens | undefined,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    (tokens === undefined ||
      (typeof owner === "object" && owner !== null && tokens.get(owner)?.has(key) === true))
  );
}

function validateEvent(
  input: unknown,
  expectedProjectId: ProjectId,
  tokens?: IntegerTokens,
): Result<StoredWorkflowEvent, EventCodecError> {
  const envelope = record(input, ENVELOPE_KEYS);
  const version = envelope?.["schemaVersion"];
  if (!envelope || !exactPositiveInteger(input, "schemaVersion", version, tokens)) {
    return err("invalid_envelope");
  }
  if (version !== VERSION) return err("unsupported_version");
  const type = envelope["type"];
  if (
    type !== "work_created" &&
    type !== "work_planning_started" &&
    type !== "store_set_initialized"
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
    !exactPositiveInteger(rawCommit, "index", index, tokens) ||
    !exactPositiveInteger(rawCommit, "count", count, tokens) ||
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
    !exactPositiveInteger(rawPayload, "completionPolicyVersion", policyVersion, tokens) ||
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

/** Inspect property names after JSON.parse has verified the grammar. */
function hasDuplicateJsonKey(text: string): boolean {
  const objects: Set<string>[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const token = text[index];
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token === '"') {
      const start = index;
      for (index += 1; text[index] !== '"'; index += 1) {
        if (text[index] === "\\") index += 1;
      }
      let next = index + 1;
      while (/[ \t\r\n]/.test(text[next] ?? "")) next += 1;
      if (text[next] !== ":") continue;
      const keys = objects[objects.length - 1]!;
      const key = JSON.parse(text.slice(start, index + 1)) as string;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

/** Decode one complete line. Error codes carry no input text or field values. */
export function decodeStoredEvent(
  text: string,
  expectedProjectId: ProjectId,
): Result<StoredWorkflowEvent, EventCodecError> {
  const tokens: IntegerTokens = new WeakMap();
  let input: unknown;
  try {
    input = JSON.parse(
      text,
      function (this: object, key: string, value: unknown, context?: { source: string }) {
        // Node 24 provides the original numeric token before its precision is lost.
        if (typeof value === "number" && context && /^[1-9][0-9]*$/.test(context.source)) {
          let fields = tokens.get(this);
          if (!fields) tokens.set(this, (fields = new Set()));
          fields.add(key);
        }
        return value;
      },
    );
  } catch {
    return err("invalid_json");
  }
  if (hasDuplicateJsonKey(text)) return err("duplicate_json_key");
  const event = validateEvent(input, expectedProjectId, tokens);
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
  const event = validateEvent(input, expectedProjectId);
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
