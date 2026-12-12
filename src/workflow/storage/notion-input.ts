import { types, isDeepStrictEqual } from "node:util";
import {
  notionDraft,
  type NotionDraft,
  contentHashOf,
  parseProjectId,
  parseUtcInstant,
  type ProjectId,
  type UtcInstant,
} from "../domain/index.js";
import { record } from "./event-fields.js";
import {
  parseOrigin,
  parseSubmission,
  MAX_SUBMISSION_ID_BYTES,
  type SubmissionOrigin,
  type WorkSubmission,
} from "./work-receipt-values.js";

// The trusted daemon supplies registration, clock and a provider that
// reads identities independently of editable page properties.
export interface NotionRegistration {
  readonly projectId: ProjectId;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly inboxId: string;
  readonly allowedSubmitters: readonly string[];
}

export interface NotionSubmissionRow {
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly inboxId: string;
  readonly projectId: ProjectId;
  readonly submissionId: string;
  readonly pages: readonly string[];
  readonly kind: "initial";
  readonly explicit: true;
  readonly submitterId: string;
  readonly createdBy:
    | { readonly kind: "person"; readonly id: string }
    | { readonly kind: "automation"; readonly id: string };
  readonly submittedAt: UtcInstant;
  readonly instructionVersion: number;
  readonly fingerprint: string;
  readonly confirmation: null | {
    readonly kind: "person";
    readonly id: string;
    readonly userId: string;
    readonly workspaceId: string;
    readonly inboxId: string;
    readonly submissionId: string;
    readonly sourceId: string;
    readonly pageId: string;
    readonly instructionVersion: number;
    readonly fingerprint: string;
    readonly confirmedAt: UtcInstant;
  };
}

export interface NotionPage {
  readonly projectId: ProjectId;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly pageId: string;
  readonly instructionVersion: number;
  readonly instruction: string;
  readonly resultSlot: string;
  readonly revisionBefore: string;
  readonly revisionAfter: string;
}

export type NotionFailure =
  | "registration_invalid"
  | "control_unverified"
  | "unverified_source"
  | "explicit_submission_required"
  | "unregistered_submitter"
  | "confirmation_required"
  | "invalid_pin"
  | "submission_changed"
  | "snapshot_mismatch"
  | "provider_unavailable"
  | "conflict"
  | "queue_read_failed"
  | "invalid_commit"
  | "store_unavailable"
  | "diagnostic_unavailable";

export class IntakeError extends Error {
  constructor(readonly reason: NotionFailure) {
    super(reason);
  }
}

export function requireInput(ok: unknown, reason: NotionFailure): asserts ok {
  if (!ok) throw new IntakeError(reason);
}

export function identifier(input: unknown): input is string {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= MAX_SUBMISSION_ID_BYTES &&
    input.trim() === input &&
    !/[\p{Cc}\p{Cs}]/u.test(input) &&
    Buffer.byteLength(input) <= MAX_SUBMISSION_ID_BYTES
  );
}
function time(input: unknown): input is UtcInstant {
  if (typeof input !== "string" || input.length > 24) return false;
  const parsed = parseUtcInstant(input);
  return parsed.ok && input === parsed.value;
}

function list(input: unknown, single = false): readonly string[] | undefined {
  if (
    types.isProxy(input) ||
    !Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    input.length === 0 ||
    (single && input.length !== 1) ||
    Reflect.ownKeys(input).length !== input.length + 1
  )
    return;
  const ids: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const property = Object.getOwnPropertyDescriptor(input, i);
    if (!property?.enumerable || !Object.hasOwn(property, "value") || !identifier(property.value))
      return;
    ids.push(property.value);
  }
  return Object.freeze(ids);
}

const registered = new WeakSet<NotionRegistration>();

export function readRegistration(input: unknown, projectId: ProjectId): NotionRegistration {
  const data = record(input, [
    "projectId",
    "workspaceId",
    "sourceId",
    "inboxId",
    "allowedSubmitters",
  ]);
  const workspaceId = data?.["workspaceId"],
    sourceId = data?.["sourceId"],
    inboxId = data?.["inboxId"];
  const allowedSubmitters = list(data?.["allowedSubmitters"]);
  requireInput(
    typeof projectId === "string" &&
      parseProjectId(projectId).ok &&
      data?.["projectId"] === projectId &&
      identifier(workspaceId) &&
      identifier(sourceId) &&
      identifier(inboxId) &&
      sourceId !== inboxId &&
      allowedSubmitters &&
      new Set(allowedSubmitters).size === allowedSubmitters.length,
    "registration_invalid",
  );
  const scope = Object.freeze({ projectId, workspaceId, sourceId, inboxId, allowedSubmitters });
  registered.add(scope);
  return scope;
}

export interface ObservedSubmission {
  readonly origin: SubmissionOrigin;
  readonly version: number;
  readonly fingerprint: string;
}
const observations = new WeakMap<ObservedSubmission, NotionRegistration>();
const snapshots = new WeakMap<WorkSubmission, ObservedSubmission>();
export function observeSubmission(
  registration: NotionRegistration,
  id: string,
  input: unknown,
  now: UtcInstant,
): ObservedSubmission {
  const data = record(input, [
    "projectId",
    "workspaceId",
    "sourceId",
    "inboxId",
    "submissionId",
    "pages",
    "kind",
    "explicit",
    "submitterId",
    "createdBy",
    "submittedAt",
    "instructionVersion",
    "fingerprint",
    "confirmation",
  ]);
  requireInput(registered.has(registration) && identifier(id), "unverified_source");
  const { workspaceId, projectId, sourceId, inboxId } = registration;
  const pageId = list(data?.["pages"], true)?.[0];
  requireInput(
    data &&
      data["projectId"] === projectId &&
      data["workspaceId"] === workspaceId &&
      data["sourceId"] === sourceId &&
      data["inboxId"] === inboxId &&
      data["submissionId"] === id &&
      pageId,
    "unverified_source",
  );
  requireInput(
    data["kind"] === "initial" && data["explicit"] === true,
    "explicit_submission_required",
  );
  const submitterId = data["submitterId"];
  requireInput(
    identifier(submitterId) && registration.allowedSubmitters.includes(submitterId),
    "unregistered_submitter",
  );
  const version = data["instructionVersion"],
    fingerprint = data["fingerprint"],
    submittedAt = data["submittedAt"];
  requireInput(
    typeof version === "number" &&
      Number.isSafeInteger(version) &&
      version >= 1 &&
      typeof fingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(fingerprint) &&
      time(submittedAt) &&
      time(now) &&
      submittedAt <= now,
    "invalid_pin",
  );
  const author = record(data["createdBy"], ["kind", "id"]);
  requireInput(author && identifier(author["id"]), "unverified_source");
  const creator = author["id"];
  const kind = author["kind"];
  let confirmationId: string | null = null;
  let confirmedAt: UtcInstant | null = null;
  if (kind === "person") {
    requireInput(creator === submitterId && data["confirmation"] === null, "unverified_source");
  } else {
    requireInput(kind === "automation", "unverified_source");
    const c = record(data["confirmation"], [
      "kind",
      "id",
      "userId",
      "workspaceId",
      "sourceId",
      "inboxId",
      "submissionId",
      "pageId",
      "instructionVersion",
      "fingerprint",
      "confirmedAt",
    ]);
    const at = c?.["confirmedAt"];
    requireInput(
      c &&
        c["kind"] === "person" &&
        identifier(c["id"]) &&
        c["userId"] === submitterId &&
        c["workspaceId"] === workspaceId &&
        c["sourceId"] === sourceId &&
        c["inboxId"] === inboxId &&
        c["submissionId"] === id &&
        c["pageId"] === pageId &&
        c["instructionVersion"] === version &&
        c["fingerprint"] === fingerprint &&
        time(at) &&
        at >= submittedAt &&
        at <= now,
      "confirmation_required",
    );
    confirmationId = c["id"];
    confirmedAt = at;
  }
  const evidence = JSON.stringify([
    "notion-author-v1",
    submittedAt,
    version,
    fingerprint,
    kind,
    creator,
    confirmationId,
    confirmedAt,
  ]);
  const origin = parseOrigin({
    workspaceId,
    inboxId,
    sourceId,
    submissionId: id,
    pageId,
    kind: "initial",
    submittedAt,
    receivedAt: now,
    submitterId,
    evidence,
  });
  const value = Object.freeze({ origin, version, fingerprint });
  observations.set(value, registration);
  return value;
}

/** Never retain provider objects across an await. */
export function readSnapshot(observed: ObservedSubmission, input: unknown): WorkSubmission {
  const registration = observations.get(observed);
  requireInput(registration, "unverified_source");
  const { projectId } = registration;
  const { origin, version, fingerprint } = observed;
  const data = record(input, [
    "projectId",
    "workspaceId",
    "sourceId",
    "pageId",
    "instructionVersion",
    "instruction",
    "resultSlot",
    "revisionBefore",
    "revisionAfter",
  ]);
  requireInput(
    data &&
      data["projectId"] === projectId &&
      data["workspaceId"] === origin.workspaceId &&
      data["sourceId"] === origin.sourceId &&
      data["pageId"] === origin.pageId,
    "unverified_source",
  );
  requireInput(
    data["instructionVersion"] === version &&
      identifier(data["revisionBefore"]) &&
      data["revisionAfter"] === data["revisionBefore"],
    "snapshot_mismatch",
  );
  let value: WorkSubmission;
  try {
    value = parseSubmission({
      ...origin,
      instructionVersion: version,
      instruction: data["instruction"],
      resultSlot: data["resultSlot"],
    });
  } catch {
    throw new IntakeError("snapshot_mismatch");
  }
  requireInput(contentHashOf(value.instruction) === fingerprint, "snapshot_mismatch");
  snapshots.set(value, observed);
  return value;
}

const verifiedSnapshots = new WeakMap<WorkSubmission, NotionDraft>();
/** Admission is process-local. It survives neither a spread copy nor a JSON round trip. */
export function verifiedDraft(row: WorkSubmission, observed?: ObservedSubmission) {
  if (observed && snapshots.get(row) !== observed) return undefined;
  return verifiedSnapshots.get(row);
}

export function confirmObservation(initial: ObservedSubmission, current: ObservedSubmission) {
  const config = observations.get(initial);
  const { receivedAt, ...binding } = current.origin;
  requireInput(
    initial !== current &&
      receivedAt >= initial.origin.receivedAt &&
      isDeepStrictEqual({ ...binding, receivedAt: initial.origin.receivedAt }, initial.origin) &&
      config &&
      observations.get(current) === config,
    "submission_changed",
  );
  return config;
}

export function confirmSnapshot(
  initial: ObservedSubmission,
  current: ObservedSubmission,
  snapshot: WorkSubmission,
): WorkSubmission {
  const config = confirmObservation(initial, current);
  requireInput(snapshots.get(snapshot) === initial, "submission_changed");
  const admitted = Object.freeze({ ...snapshot, receivedAt: current.origin.receivedAt });
  const draft = notionDraft(config, admitted);
  requireInput(draft, "snapshot_mismatch");
  snapshots.set(admitted, current);
  verifiedSnapshots.set(admitted, draft);
  return admitted;
}
