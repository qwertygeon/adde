import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { trialQuestionSchema, type AttemptBinding, type OrcaReceipt } from "./orca.js";
import { notionId } from "./read-response.js";
import { trialAnswerSchema } from "./trial-answer.js";
import { utcMillis } from "./trial-readiness.js";

/** Evidence captured by the trusted controller at completion. Runtime locations may change on restore. */
export interface CompletedTrialConversation {
  attempt: AttemptBinding;
  receipt: OrcaReceipt;
  ownerId: string;
  pageId: string;
  requestId: string;
  result: { blockId: string; version: number; text: string; turnId: string };
  threadId: string;
  hostId: string;
  terminal: string;
  incarnationId: string;
  workClosed: boolean;
  environment: { providerAccount: string; filesDigest: string; effectivePermissions: string };
}
export function trialFilesDigest(files: {
  guide: string | Uint8Array;
  help: string | Uint8Array;
}): string {
  const digest = (contents: string | Uint8Array) =>
    createHash("sha256").update(contents).digest("hex");
  return createHash("sha256")
    .update(
      JSON.stringify([
        ["안내서.md", digest(files.guide)],
        ["help.txt", digest(files.help)],
      ]),
    )
    .digest("hex");
}
const pageId = z.string().refine((v) => notionId(v) === v);
const directiveSchema = z
  .object({
    kind: z.literal("추가 지시"),
    submissionId: pageId,
    pageId,
    resultBlockId: pageId,
    resultVersion: z.int().positive(),
    instructionVersion: z.int().positive(),
    text: z
      .string()
      .min(1)
      .max(2000)
      .refine((s) => s.trim().length > 0),
    submitter: trialAnswerSchema.shape.submitter,
    createdAt: z.iso.datetime(),
    editedAt: z.iso.datetime(),
  })
  .strict();
export type TrialDirective = z.infer<typeof directiveSchema>;

export interface ContinuationPlace {
  route: "idle" | "restored";
  threadId: string;
  hostId: string;
  headTurnId: string;
  terminal: string;
  incarnationId: string;
  originReceipt: OrcaReceipt;
  originAttempt: AttemptBinding;
  environment: CompletedTrialConversation["environment"];
  result: CompletedTrialConversation["result"];
  lease: string;
}
export type Missing =
  "conditional-input" | "thread" | "workspace" | "permissions" | "original-result" | "identity";
type Placement =
  | ContinuationPlace
  | { route: "busy" | "started_fresh" | "reopened" }
  | { route: "unavailable"; missing: Missing };
export interface ContinuationTicket {
  submissionId: string;
  pageId: string;
  parentWorkId: string;
  workId: string;
  instructionVersion: number;
  resultVersion: number;
  resultBlockId: string;
  ownerId: string;
  place: ContinuationPlace;
}
export interface ContinuationInput {
  ticket: ContinuationTicket;
  role: "user";
  parentTurnId: string;
  turnId: string;
  text: string;
}
export interface ContinuationReport {
  role: "assistant";
  completed: true;
  threadId: string;
  turnId: string;
  submissionId: string;
  text: string;
}
/** The local owner observes the actual input separately from a send acknowledgement.
 * It must serialize all turns, recheck the lease and predecessor and only then read the body. */
export interface TrialContinuationHost {
  locate(
    origin: Pick<
      CompletedTrialConversation,
      "receipt" | "attempt" | "threadId" | "hostId" | "terminal" | "incarnationId" | "pageId"
    > & { resultBlockId: string; resultVersion: number; resultTurnId: string },
  ): Promise<Placement>;
  acceptIfCurrent(ticket: ContinuationTicket, body: () => string): Promise<"accepted" | "refused">;
  input(submissionId: string): Promise<ContinuationInput | undefined>;
  /** Positive owner evidence that this exact reservation still has an unused ID and the same idle predecessor. */
  unconsumedAt(ticket: ContinuationTicket): Promise<ContinuationTicket | undefined>;
  report(input: ContinuationInput): Promise<ContinuationReport | undefined>;
}
export type ContinuationLookup = Pick<TrialContinuationHost, "locate">;
export type ContinuationStatus =
  | {
      status:
        | "held"
        | "waiting-for-idle"
        | "target-changed"
        | "delivery-pending"
        | "lookup-incomplete"
        | "report-pending"
        | "continued"
        | "reported";
    }
  | { status: "cannot-resume-original"; missing: Missing; next: "offer-new-conversation" };
function cannotResume(missing: Missing): ContinuationStatus {
  return { status: "cannot-resume-original", missing, next: "offer-new-conversation" };
}

/** Isolated continuation model. The prototype keeps the original result and termination as an immutable record. */
export function localTrialContinuation(db: DatabaseSync, completed: CompletedTrialConversation) {
  const origin = structuredClone(completed);
  if (
    !trialQuestionSchema.shape.binding.safeParse(origin.attempt).success ||
    !trialQuestionSchema.shape.receipt.safeParse(origin.receipt).success ||
    origin.receipt.dispatchKey !== origin.attempt.dispatchKey ||
    !origin.result.text.trim() ||
    !Number.isSafeInteger(origin.result.version) ||
    origin.result.version < 1 ||
    !origin.threadId ||
    !origin.hostId ||
    !origin.result.turnId ||
    !origin.terminal ||
    !origin.incarnationId ||
    !origin.environment.providerAccount ||
    !origin.environment.effectivePermissions ||
    !/^[a-f0-9]{64}$/.test(origin.environment.filesDigest) ||
    [origin.pageId, origin.requestId, origin.ownerId, origin.result.blockId].some(
      (v) => !v || notionId(v) !== v,
    )
  )
    throw Error("Invalid original conversation.");
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_completed_result (
    page TEXT NOT NULL, block TEXT NOT NULL, version INTEGER NOT NULL, original TEXT NOT NULL, PRIMARY KEY(page,block,version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pilot_directive (
    submission TEXT PRIMARY KEY, original TEXT NOT NULL, copy TEXT NOT NULL, work_id TEXT NOT NULL,
    reservation TEXT, observed TEXT, result TEXT,
    CHECK(observed IS NULL OR reservation IS NOT NULL), CHECK(result IS NULL OR observed IS NOT NULL)
  ) STRICT`);
  const {
    pageId: page,
    result: { blockId: block, version },
  } = origin;
  db.prepare("INSERT INTO pilot_completed_result VALUES(?,?,?,?) ON CONFLICT DO NOTHING").run(
    page,
    block,
    version,
    JSON.stringify(origin),
  );
  const original = String(
    db
      .prepare("SELECT original FROM pilot_completed_result WHERE page=? AND block=? AND version=?")
      .get(page, block, version)?.original,
  );
  if (!same(origin, JSON.parse(original))) throw Error("The original result changed.");
  const find = (id: string) =>
    db.prepare("SELECT * FROM pilot_directive WHERE submission=?").get(id);
  function checkPlace(place: Placement): ContinuationStatus | undefined {
    if (place.route === "unavailable") return cannotResume(place.missing);
    if (place.route === "started_fresh" || place.route === "reopened")
      return cannotResume("thread");
    if (place.route === "busy") return { status: "waiting-for-idle" };
    if ((place.route !== "idle" && place.route !== "restored") || !("threadId" in place))
      return cannotResume("identity");
    if (
      place.threadId !== origin.threadId ||
      place.hostId !== origin.hostId ||
      place.environment.providerAccount !== origin.environment.providerAccount ||
      !same(place.originReceipt, origin.receipt) ||
      !same(place.originAttempt, origin.attempt) ||
      !place.lease ||
      !place.terminal ||
      !place.incarnationId ||
      (place.route === "idle" &&
        (place.terminal !== origin.terminal || place.incarnationId !== origin.incarnationId))
    )
      return cannotResume("identity");
    if (place.environment.filesDigest !== origin.environment.filesDigest)
      return cannotResume("workspace");
    if (place.environment.effectivePermissions !== origin.environment.effectivePermissions)
      return cannotResume("permissions");
    if (place.headTurnId !== origin.result.turnId || !same(place.result, origin.result))
      return { status: "target-changed" };
  }
  return async function advance(
    verifiedCopy: unknown,
    host: TrialContinuationHost | ContinuationLookup,
  ): Promise<ContinuationStatus> {
    // The caller supplies a controller-verified submission snapshot; model/tool input never enters this API.
    const parsed = directiveSchema.safeParse(verifiedCopy);
    if (!parsed.success) return { status: "held" };
    const copy = parsed.data,
      id = copy.submissionId;
    let created: number, edited: number;
    try {
      created = utcMillis(copy.createdAt);
      edited = utcMillis(copy.editedAt);
    } catch {
      return { status: "held" };
    }
    if (
      copy.pageId !== page ||
      copy.submitter.userId !== origin.ownerId ||
      [origin.requestId, page, block].includes(id) ||
      created > edited ||
      (copy.submitter.kind === "person"
        ? created !== edited
        : copy.submitter.botId === copy.submitter.userId)
    )
      return { status: "held" };
    db.prepare(
      "INSERT INTO pilot_directive(submission,original,copy,work_id) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
    ).run(
      id,
      original,
      JSON.stringify(copy),
      origin.workClosed ? "followup-" + randomUUID() : origin.attempt.workId,
    );
    const row = find(id);
    if (!row || row.original !== original || !same(copy, JSON.parse(String(row.copy))))
      return { status: "held" };
    if (
      copy.resultBlockId !== block ||
      copy.resultVersion !== version ||
      copy.instructionVersion !== origin.attempt.instructionVersion
    )
      return { status: "target-changed" };
    const ticketFor = (place: ContinuationPlace): ContinuationTicket => ({
      submissionId: id,
      pageId: page,
      parentWorkId: origin.attempt.workId,
      workId: String(row.work_id),
      instructionVersion: copy.instructionVersion,
      resultVersion: version,
      resultBlockId: block,
      ownerId: origin.ownerId,
      place,
    });
    let reservation = row.reservation;
    let justClaimed = false;
    try {
      if (reservation === null) {
        const place = await host.locate({
          receipt: structuredClone(origin.receipt),
          attempt: structuredClone(origin.attempt),
          threadId: origin.threadId,
          hostId: origin.hostId,
          terminal: origin.terminal,
          incarnationId: origin.incarnationId,
          pageId: page,
          resultBlockId: block,
          resultVersion: version,
          resultTurnId: origin.result.turnId,
        });
        const unavailable = checkPlace(place);
        if (unavailable) return unavailable;
        if (!("threadId" in place)) return { status: "held" };
        if (!("acceptIfCurrent" in host)) return cannotResume("conditional-input");
        const ticket = ticketFor(place),
          encoded = JSON.stringify(ticket);
        const claim = db
          .prepare(
            "UPDATE pilot_directive SET reservation=? WHERE submission=? AND reservation IS NULL",
          )
          .run(encoded, id);
        justClaimed = claim.changes === 1;
        reservation = find(id)?.reservation ?? null;
      }
      if (typeof reservation !== "string") return { status: "delivery-pending" };
      const ticket: ContinuationTicket = JSON.parse(reservation);
      if (!ticket?.place || checkPlace(ticket.place) || !same(ticket, ticketFor(ticket.place)))
        return { status: "held" };
      if (!("acceptIfCurrent" in host)) return { status: "delivery-pending" };
      let input: ContinuationInput | undefined =
        row.observed === null ? await host.input(id) : JSON.parse(String(row.observed));
      if (
        !input &&
        (justClaimed || same(await host.unconsumedAt(structuredClone(ticket)), ticket))
      ) {
        // Recovery requires positive non-consumption at the same head. The owner checks it again
        // while accepting one submission ID, before it obtains the instruction body.
        let refused = false;
        try {
          refused =
            (await host.acceptIfCurrent(structuredClone(ticket), () => copy.text)) === "refused";
        } catch {
          // A lost acknowledgement can follow a committed input. Read the provider's own record.
        }
        input = await host.input(id);
        if (!input && refused) {
          db.prepare(
            "UPDATE pilot_directive SET reservation=NULL WHERE submission=? AND reservation=? AND observed IS NULL",
          ).run(id, reservation);
          return { status: "target-changed" };
        }
      }
      if (!input) return { status: "delivery-pending" };
      if (
        !same(input.ticket, ticket) ||
        input.role !== "user" ||
        typeof input.turnId !== "string" ||
        !input.turnId.trim() ||
        input.turnId === origin.result.turnId ||
        input.parentTurnId !== origin.result.turnId ||
        input.text !== copy.text
      )
        return { status: "held" };
      const encodedInput = JSON.stringify(input);
      db.prepare(
        "UPDATE pilot_directive SET observed=? WHERE submission=? AND reservation=? AND observed IS NULL",
      ).run(encodedInput, id, reservation);
      const current = find(id);
      if (!current || !same(JSON.parse(String(current.observed)), input)) return { status: "held" };
      if (current.result !== null) return { status: "reported" };
      const report = await host.report(structuredClone(input));
      if (!report) return { status: "continued" };
      if (
        report.completed !== true ||
        report.role !== "assistant" ||
        report.threadId !== origin.threadId ||
        report.turnId !== input.turnId ||
        report.submissionId !== id ||
        typeof report.text !== "string" ||
        !report.text.trim()
      )
        return { status: "held" };
      const next = {
        pageId: page,
        previousResultBlockId: block,
        previousResultVersion: version,
        submissionId: id,
        workId: ticket.workId,
        report,
      };
      db.prepare(
        "UPDATE pilot_directive SET result=? WHERE submission=? AND observed=? AND result IS NULL",
      ).run(JSON.stringify(next), id, String(current.observed));
      return same(JSON.parse(String(find(id)?.result)), next)
        ? { status: "reported" }
        : { status: "held" };
    } catch {
      const current = find(id);
      if (typeof current?.observed === "string") return { status: "report-pending" };
      return {
        status: typeof current?.reservation === "string" ? "delivery-pending" : "lookup-incomplete",
      };
    }
  };
}
