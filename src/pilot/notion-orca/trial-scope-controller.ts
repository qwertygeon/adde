import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as same } from "node:util";
import { compareExample, renderComparison, type ExampleWorkspace } from "./comparison.js";
import {
  answerInputSchema,
  scopeReportSchema,
  trialQuestionKey,
  trialScopeAnswer,
  TrialWorkerConflict,
  type AttemptBinding,
  type OrcaReceipt,
  type TrialWorkerQuestion,
} from "./orca.js";
import { matchesTrialAnswer, trialAnswerSchema } from "./trial-answer.js";
import { callIdentity, type ScopeCallIdentity, type ScopeReply } from "./trial-scope-mcp.mjs";
import type { ScopeChannel, ScopePeerObservation } from "./trial-scope-channel.js";
import type { NativeScopeState } from "./trial-scope-native.js";
import type { NotionReadConfig } from "./read.js";
import type { TrialQuestionTarget } from "./trial-publish.js";
import { localTrialScopeTool, trialScopeTool, type ScopeToolEndpoint } from "./trial-scope-tool.js";
export interface TrialScopeConnection {
  channel(attempt: AttemptBinding): Promise<Pick<ScopeChannel, "observe" | "offer">>;
  read(
    attempt: AttemptBinding,
    receipt: OrcaReceipt,
    id: ScopeCallIdentity,
  ): Promise<(NativeScopeState & { worker: TrialWorkerQuestion }) | undefined>;
}
export function scopeConnectionStore(db: DatabaseSync, key: string) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS notion_trial_scope (key TEXT PRIMARY KEY, identity TEXT NOT NULL) STRICT;
     CREATE TABLE IF NOT EXISTS notion_trial_scope_peer (
       key TEXT NOT NULL, identity TEXT NOT NULL, connection_id TEXT NOT NULL,
       PRIMARY KEY (key, identity)
     ) STRICT`,
  );
  const select = db.prepare(
    "SELECT connection_id FROM notion_trial_scope_peer WHERE key=? AND identity=?",
  );
  const pin = db.prepare(`INSERT INTO notion_trial_scope_peer (key,identity,connection_id)
      SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM notion_trial_scope WHERE key=?)
      ON CONFLICT(key,identity) DO NOTHING`);
  const marker = (id: ScopeCallIdentity) => {
    const value = select.get(key, JSON.stringify(callIdentity(id)))?.connection_id;
    return typeof value === "string" ? value : undefined;
  };
  return {
    marker,
    remember(id: ScopeCallIdentity, candidate: string) {
      pin.run(key, JSON.stringify(callIdentity(id)), candidate, key);
      return marker(id);
    },
  };
}
export async function inspectScope(
  db: DatabaseSync,
  connection: TrialScopeConnection,
  attempt: AttemptBinding,
  receipt: OrcaReceipt,
) {
  const pins = scopeConnectionStore(db, attempt.dispatchKey);
  const channel = await connection.channel(attempt),
    current = channel.observe();
  const get = () =>
    db.prepare("SELECT identity FROM notion_trial_scope WHERE key=?").get(attempt.dispatchKey)
      ?.identity;
  const stored = get();
  const id = callIdentity(stored === undefined ? current?.identity : JSON.parse(String(stored)));
  if (!id) return;
  // Reserve the first authenticated socket before the async native read. A concurrent
  // poll cannot substitute a reconnect. A pre-existing question never acquires a marker.
  const marker =
    stored === undefined && current?.firstConnectionId
      ? pins.remember(id, current.firstConnectionId)
      : pins.marker(id);
  const peer: ScopePeerObservation | undefined =
    typeof marker === "string"
      ? { identity: id, connectionId: marker, firstConnectionId: marker }
      : undefined;
  const originalConnectionId = () =>
    peer && same(channel.observe(), peer) ? peer.connectionId : undefined;
  const state = await connection.read(attempt, receipt, id);
  if (!state) return;
  if (
    !same(state.worker.binding, attempt) ||
    !same(state.worker.receipt, receipt) ||
    state.worker.threadId !== id.threadId ||
    state.worker.turnId !== id.turnId
  )
    throw new TrialWorkerConflict("Replaced scope worker.");
  if (state.state === "open" && current && !same(id, current.identity))
    throw new TrialWorkerConflict("Replaced scope call.");
  if (stored === undefined) {
    if (state.state !== "open" || !peer || !same(peer, current)) return;
    db.prepare("INSERT OR IGNORE INTO notion_trial_scope VALUES(?,?)").run(
      attempt.dispatchKey,
      JSON.stringify(id),
    );
    if (!same(callIdentity(JSON.parse(String(get()))), id))
      throw new TrialWorkerConflict("Conflicting scope identity.");
  }
  const stillOpen = async () => {
    if (!originalConnectionId()) return false;
    const latest = await connection.read(attempt, receipt, id);
    return (
      latest?.state === "open" &&
      same(latest.worker, state.worker) &&
      originalConnectionId() !== undefined
    );
  };
  const offer = (answer: ScopeReply) => {
    if (peer) channel.offer(peer, answer);
  };
  return { id, state, originalConnectionId, stillOpen, offer };
}
export type ScopeInspection = NonNullable<Awaited<ReturnType<typeof inspectScope>>>;
export async function advanceScopeAnswer(
  db: DatabaseSync,
  config: NotionReadConfig,
  target: TrialQuestionTarget,
  workspace: ExampleWorkspace,
  observed: ScopeInspection,
  http: typeof fetch,
) {
  const { id, state } = observed,
    address = { worker: state.worker, callId: id.callId };
  if (!same(target.question.worker, state.worker))
    return { status: "held", reason: "report-invalid" } as const;
  const service = localTrialScopeTool(db, target, workspace);
  if (!service.pin(address)) return { status: "held", reason: "binding-mismatch" } as const;
  const copy = await service.collect(config, http);
  if (state.state === "expired") return { status: "question-expired" } as const;
  if (copy === "waiting") return { status: "question-open" } as const;
  if (copy !== "saved") return { status: "answer-read-incomplete" } as const;
  if (state.state === "answered" && !state.input)
    return { status: "held", reason: "report-invalid" } as const;
  const endpoint: ScopeToolEndpoint = {
    observe: () =>
      state.state === "answered" && state.input
        ? { address, state: "answered", input: state.input }
        : { address, state: observed.originalConnectionId() ? "open" : "disconnected" },
    replyIfOpen: async (_, input, signal) => {
      if (!signal.aborted && (await observed.stillOpen()) && !signal.aborted) observed.offer(input);
    },
  };
  const status = await service.call({ name: trialScopeTool.name, arguments: {} }, endpoint, {
    signal: new AbortController().signal,
    waitMs: 45_000,
  });
  if (status === "held") return { status: "held", reason: "report-invalid" } as const;
  if (status !== "answered") return { status: "answer-delivery-pending" } as const;
  if (!state.final || !state.input) return { status: "answer-delivered" } as const;
  const result = service.recordResult({
    address,
    turnId: id.turnId,
    role: "assistant",
    phase: "final_answer",
    completed: true,
    deliveryId: state.input.deliveryId,
    scope: state.input.text,
    evidence: state.final,
  });
  return result
    ? ({ status: "answer-delivered" } as const)
    : ({ status: "held", reason: "report-invalid" } as const);
}
/** Recover the exact question, native input and verified final before using the ordinary publication reservation. */
export function storedScopeReport(
  db: DatabaseSync,
  target: TrialQuestionTarget,
  workspace: ExampleWorkspace,
) {
  const key = trialQuestionKey(target.attempt),
    expected = compareExample(workspace);
  const exists = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('notion_trial_scope','pilot_open_scope')",
    )
    .get()?.n;
  if (exists !== 2 || !expected) return;
  const row = db
    .prepare(
      "SELECT * FROM pilot_open_scope WHERE question_key=? AND issued=1 AND answered=1 AND result IS NOT NULL",
    )
    .get(key);
  const raw = db
    .prepare("SELECT identity FROM notion_trial_scope WHERE key=?")
    .get(target.attempt.dispatchKey)?.identity;
  if (!row || !raw) return;
  const id = callIdentity(JSON.parse(String(raw))),
    worker = target.question.worker;
  if (
    !id ||
    row.call_id !== id.callId ||
    id.threadId !== worker.threadId ||
    id.turnId !== worker.turnId ||
    !same(JSON.parse(String(row.workspace)), workspace) ||
    !same(JSON.parse(String(row.target)), target)
  )
    return;
  const copy = JSON.parse(String(row.copy)),
    answer = trialAnswerSchema.parse(copy.answer),
    input = answerInputSchema.parse(copy.input);
  if (
    !matchesTrialAnswer(answer, target) ||
    input.questionKey !== key ||
    input.text !== answer.text ||
    input.version !== answer.version ||
    !same(JSON.parse(String(row.result)), {
      pageId: target.binding.pageId,
      blockId: target.resultBlockId,
      turnId: id.turnId,
      deliveryId: input.deliveryId,
      text:
        trialScopeAnswer +
        " 검토했습니다.\n" +
        renderComparison(expected, target.attempt.instructionVersion),
    })
  )
    return;
  const report = scopeReportSchema.parse({
    binding: target.attempt,
    receipt: target.receipt,
    evidence: expected,
    scopeCall: { worker, callId: id.callId, sessionId: id.sessionId, input },
  });
  return { report, answer };
}
