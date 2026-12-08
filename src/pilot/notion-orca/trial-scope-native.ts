import { isDeepStrictEqual as same } from "node:util";
import { z } from "zod";
import { evidenceSchema, type ComparisonEvidence } from "./comparison.js";
import {
  TrialWorkerConflict,
  answerInputSchema,
  trialScopeAnswer,
  type TrialAnswerInput,
} from "./orca.js";
import { scopeToolName, type ScopeCallIdentity } from "./trial-scope-mcp.mjs";
export interface NativeScopeState {
  state: "open" | "answered" | "expired";
  input?: TrialAnswerInput;
  final?: ComparisonEvidence;
}
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const finalSchema = z
  .object({
    kind: z.literal("scope-report"),
    key: z.string(),
    scope: z.literal(trialScopeAnswer),
    guide: evidenceSchema.shape.guide.strict(),
    help: evidenceSchema.shape.help.strict(),
  })
  .strict();
const conflict = (): never => {
  throw new TrialWorkerConflict("Conflicting scope call evidence.");
};
export const scopedAssignmentLine =
  "Use the assigned ask_trial_scope tool exactly once, with empty arguments, and wait for its result in this turn.";
/** The live private stdio peer supplies the originating call identity. Begin events are not durable.
 * After issuing, only a native end/item for that call can confirm receipt. */
export function nativeScopeState(
  lines: string,
  workspace: string,
  key: string,
  server: string,
  id: ScopeCallIdentity,
  discontinuous: (type: string, p: Record<string, unknown>, thread: string) => boolean,
): NativeScopeState | undefined {
  if (!lines.endsWith("\n")) return;
  let meta = false,
    active: string | undefined,
    started = false,
    addressed = false,
    finished = false,
    aborted = false;
  let result: TrialAnswerInput | undefined,
    final: string | undefined,
    finalEvidence: ComparisonEvidence | undefined,
    paged = false,
    ordinal = 0;
  const all = lines.slice(0, -1).split("\n");
  for (const line of all) {
    const r: unknown = JSON.parse(line);
    if (!obj(r) || typeof r.type !== "string" || !obj(r.payload)) return conflict();
    const p = r.payload,
      t = r.type;
    if (t === "session_meta") {
      if (
        meta ||
        ordinal !== 0 ||
        p.id !== id.threadId ||
        p.cwd !== workspace ||
        (p.session_id != null && p.session_id !== id.sessionId)
      )
        return conflict();
      meta = true;
      paged = p.history_mode === "paginated" || r.ordinal !== undefined;
    }
    if (
      !meta ||
      ((paged || r.ordinal !== undefined) && r.ordinal !== ordinal) ||
      discontinuous(t, t === "session_meta" ? { ...p, session_id: id.threadId } : p, id.threadId) ||
      (p.thread_id != null && p.thread_id !== id.threadId)
    )
      return conflict();
    ordinal++;
    if (t === "event_msg" && (p.type === "task_started" || p.type === "turn_started")) {
      if (active || typeof p.turn_id !== "string") return conflict();
      active = p.turn_id;
      if (active === id.turnId) {
        if (started) return conflict();
        started = true;
      }
      continue;
    }
    if (t === "turn_context" && p.cwd != null && p.cwd !== workspace) return conflict();
    const inTurn = active === id.turnId;
    if (t === "response_item" && p.type === "message" && Array.isArray(p.content)) {
      const text = p.content
        .map((i) => (obj(i) && typeof i.text === "string" ? i.text : ""))
        .join("");
      if (
        p.role === "user" &&
        text.includes("ADDE two-file comparison. Assignment " + key + "\n") &&
        text.includes(scopedAssignmentLine)
      ) {
        if (!inTurn || addressed) return conflict();
        addressed = true;
      } else if (inTurn && addressed && p.role === "user") return conflict();
      if (inTurn && p.role === "assistant" && p.phase === "final_answer") {
        if (final !== undefined) return conflict();
        final = text;
      }
    }
    let received: unknown;
    if (
      t === "event_msg" &&
      p.type === "mcp_tool_call_end" &&
      obj(p.invocation) &&
      p.invocation.server === server
    ) {
      if (
        !inTurn ||
        !addressed ||
        p.turn_id !== id.turnId ||
        p.call_id !== id.callId ||
        p.invocation.tool !== scopeToolName ||
        !same(p.invocation.arguments ?? {}, {})
      )
        return conflict();
      received = obj(p.result) ? p.result.Ok : undefined;
      if (!received) aborted = true;
    }
    if (
      t === "event_msg" &&
      p.type === "item_completed" &&
      obj(p.item) &&
      p.item.type === "McpToolCall" &&
      p.item.server === server
    ) {
      const i = p.item;
      if (
        !inTurn ||
        !addressed ||
        p.thread_id !== id.threadId ||
        p.turn_id !== id.turnId ||
        i.id !== id.callId ||
        i.tool !== scopeToolName ||
        !same(i.arguments ?? {}, {})
      )
        return conflict();
      if (i.status !== "completed" || i.error != null) aborted = true;
      else received = i.result;
    }
    if (received) {
      if (
        final !== undefined ||
        result ||
        aborted ||
        !obj(received) ||
        received.isError === true ||
        received.is_error === true ||
        !same(received.content, [{ type: "text", text: trialScopeAnswer }]) ||
        !obj(received._meta)
      )
        return conflict();
      const tag = received._meta["adde/delivery"];
      if (!obj(tag)) return conflict();
      const input = answerInputSchema.safeParse({
        deliveryId: tag.id,
        questionKey: tag.key,
        version: tag.version,
        text: trialScopeAnswer,
      });
      if (!input.success || input.data.questionKey !== key + "/scope") return conflict();
      result = input.data;
    }
    if (
      t === "event_msg" &&
      (p.type === "task_complete" || p.type === "turn_complete" || p.type === "turn_aborted")
    ) {
      if (!active || p.turn_id !== active) return conflict();
      if (inTurn) {
        finished = true;
        if (p.type === "turn_aborted" || !result) aborted = true;
        else if (final && final === p.last_agent_message) {
          const parsed = finalSchema.safeParse(JSON.parse(final));
          if (!parsed.success || parsed.data.key !== key) return conflict();
          finalEvidence = { guide: parsed.data.guide, help: parsed.data.help };
        }
      }
      active = undefined;
    }
  }
  if (!started || !addressed) return;
  if (aborted || (final !== undefined && !result)) return { state: "expired" };
  if (result)
    return { state: "answered", input: result, ...(finalEvidence ? { final: finalEvidence } : {}) };
  if (!finished && active === id.turnId) return { state: "open" };
}
