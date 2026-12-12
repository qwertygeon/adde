import { types } from "node:util";
import {
  contentHashOf,
  parseEntityId,
  parseProjectId,
  parseUtcInstant,
  type CommitId,
  type ProjectId,
  type UtcInstant,
  type WorkId,
} from "../domain/index.js";
import { fail } from "./store-files.js";

export interface WorkSubmission {
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly submissionId: string;
  readonly sourceId: string;
  readonly pageId: string;
  readonly kind: "initial";
  readonly submitterId: string;
  readonly evidence: string;
  readonly submittedAt: UtcInstant;
  readonly receivedAt: UtcInstant;
  readonly instructionVersion: number;
  readonly instruction: string;
  readonly resultSlot: string;
}

export interface SubmissionReceipt extends WorkSubmission {
  readonly projectId: ProjectId;
  readonly workId: WorkId;
  readonly commitId: CommitId;
  readonly fingerprint: string;
}

// External IDs are opaque until the source registration and authentication boundary.
export const MAX_SUBMISSION_ID_BYTES = 256;
export const MAX_SUBMISSION_EVIDENCE_BYTES = 4096;
export const MAX_SUBMISSION_INSTRUCTION_BYTES = 64 * 1024;

const ORIGIN_KEYS = [
  "workspaceId",
  "inboxId",
  "submissionId",
  "sourceId",
  "pageId",
  "kind",
  "submitterId",
  "evidence",
  "submittedAt",
  "receivedAt",
] as const satisfies readonly (keyof WorkSubmission)[];
const SUBMISSION_KEYS = [
  ...ORIGIN_KEYS,
  "instructionVersion",
  "instruction",
  "resultSlot",
] as const;
const RECEIPT_KEYS = [
  ...SUBMISSION_KEYS,
  "projectId",
  "workId",
  "commitId",
  "fingerprint",
] as const;
export type SubmissionOrigin = Pick<WorkSubmission, (typeof ORIGIN_KEYS)[number]>;

type Input = Readonly<Record<string, unknown>>;
type Invalid = () => never;
const invalidSubmission: Invalid = () => fail("invalid_submission");
const invalidStored: Invalid = () => fail("invalid_work_state");

function record(input: unknown, keys: readonly string[], invalid: Invalid): Input {
  if (typeof input !== "object" || input === null || types.isProxy(input)) invalid();
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const own = Reflect.ownKeys(input);
  if (own.length !== keys.length) invalid();
  const data = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) invalid();
    data[key] = descriptor.value as unknown;
  }
  return data;
}

function text(value: unknown, maxBytes: number, invalid: Invalid): string {
  if (
    typeof value !== "string" ||
    value.length > maxBytes ||
    value.trim().length === 0 ||
    value.includes("\0") ||
    /\p{Cs}/u.test(value) ||
    Buffer.byteLength(value, "utf8") > maxBytes
  )
    invalid();
  return value;
}

function identifier(value: unknown, invalid: Invalid): string {
  const id = text(value, MAX_SUBMISSION_ID_BYTES, invalid);
  if (id.trim() !== id || /\p{Cc}/u.test(id)) invalid();
  return id;
}

function instant(value: unknown, invalid: Invalid): UtcInstant {
  const parsed = parseUtcInstant(text(value, 24, invalid));
  if (!parsed.ok) invalid();
  return parsed.value;
}

function origin(input: Input, invalid: Invalid): SubmissionOrigin {
  if (input["kind"] !== "initial") invalid();
  return {
    workspaceId: identifier(input["workspaceId"], invalid),
    inboxId: identifier(input["inboxId"], invalid),
    submissionId: identifier(input["submissionId"], invalid),
    sourceId: identifier(input["sourceId"], invalid),
    pageId: identifier(input["pageId"], invalid),
    kind: "initial",
    submitterId: identifier(input["submitterId"], invalid),
    evidence: text(input["evidence"], MAX_SUBMISSION_EVIDENCE_BYTES, invalid),
    submittedAt: instant(input["submittedAt"], invalid),
    receivedAt: instant(input["receivedAt"], invalid),
  };
}

function submission(input: Input, invalid: Invalid): WorkSubmission {
  const instructionVersion = input["instructionVersion"];
  if (
    typeof instructionVersion !== "number" ||
    !Number.isSafeInteger(instructionVersion) ||
    instructionVersion < 1
  )
    invalid();
  return {
    ...origin(input, invalid),
    instructionVersion,
    instruction: text(input["instruction"], MAX_SUBMISSION_INSTRUCTION_BYTES, invalid),
    resultSlot: identifier(input["resultSlot"], invalid),
  };
}

export function parseOrigin(input: unknown): SubmissionOrigin {
  return Object.freeze(origin(record(input, ORIGIN_KEYS, invalidSubmission), invalidSubmission));
}

export function parseSubmission(input: unknown): WorkSubmission {
  return Object.freeze(
    submission(record(input, SUBMISSION_KEYS, invalidSubmission), invalidSubmission),
  );
}

export function storedOrigin(input: Input): SubmissionOrigin {
  const parsed = origin(input, invalidStored);
  if (parsed.submittedAt !== input["submittedAt"] || parsed.receivedAt !== input["receivedAt"])
    invalidStored();
  return parsed;
}

export function checkedProjectId(value: unknown): ProjectId {
  const parsed = parseProjectId(identifier(value, invalidStored));
  return parsed.ok ? parsed.value : invalidStored();
}

export function makeReceipt(
  projectId: ProjectId,
  workId: WorkId,
  commitId: CommitId,
  input: WorkSubmission,
): SubmissionReceipt {
  const data = parseSubmission(input);
  return parseReceipt({
    ...data,
    projectId,
    workId,
    commitId,
    fingerprint: contentHashOf(data.instruction),
  });
}

export function parseReceipt(input: unknown): SubmissionReceipt {
  const recordData = record(input, RECEIPT_KEYS, invalidStored);
  const data = submission(recordData, invalidStored);
  const workId = parseEntityId("work", identifier(recordData["workId"], invalidStored));
  const commitId = parseEntityId("commit", identifier(recordData["commitId"], invalidStored));
  const fingerprint = contentHashOf(data.instruction);
  if (
    !workId.ok ||
    !commitId.ok ||
    fingerprint !== recordData["fingerprint"] ||
    data.submittedAt !== recordData["submittedAt"] ||
    data.receivedAt !== recordData["receivedAt"]
  )
    invalidStored();
  return Object.freeze({
    ...data,
    projectId: checkedProjectId(recordData["projectId"]),
    workId: workId.value,
    commitId: commitId.value,
    fingerprint,
  });
}

export function sameReceipt(a: SubmissionReceipt, b: SubmissionReceipt): boolean {
  return RECEIPT_KEYS.every((key) => a[key] === b[key]);
}
