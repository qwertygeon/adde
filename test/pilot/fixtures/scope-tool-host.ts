import { MessageChannel } from "node:worker_threads";
import { isDeepStrictEqual as same } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import {
  answerInputSchema,
  trialQuestionKey,
  type TrialAnswerInput,
} from "../../../src/pilot/notion-orca/orca.js";
import type {
  ScopeToolAddress,
  ScopeToolEndpoint,
  ScopeToolView,
  CompletedScopeToolTurn,
} from "../../../src/pilot/notion-orca/trial-scope-tool.js";

/** Synthetic provider. Its SQLite slot is independent of the controller's answer reservation.
 * A lease represents the authenticated connection to one already pending native tool call. */
export function scopeProvider(db: DatabaseSync, address: ScopeToolAddress) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_tool_call (
    slot INTEGER PRIMARY KEY, address TEXT NOT NULL, lease INTEGER NOT NULL, state TEXT NOT NULL, received TEXT
  ) STRICT; CREATE TABLE IF NOT EXISTS native_tool_final(slot INTEGER PRIMARY KEY, completion TEXT NOT NULL) STRICT`);
  db.prepare("INSERT OR IGNORE INTO native_tool_call VALUES(1,?,1,'open',NULL)").run(
    JSON.stringify(address),
  );
  const row = () => db.prepare("SELECT * FROM native_tool_call WHERE slot=1").get()!;
  const received = () => {
    const data = row().received;
    return data === null ? undefined : (JSON.parse(String(data)) as TrialAnswerInput);
  };
  return {
    received,
    finish(evidence: unknown): CompletedScopeToolTurn {
      const input = received();
      if (!input) throw Error("No accepted tool result");
      const original: ScopeToolAddress = JSON.parse(String(row().address));
      const final: CompletedScopeToolTurn = {
        address: original,
        turnId: original.worker.turnId,
        completed: true,
        role: "assistant",
        phase: "final_answer",
        deliveryId: input.deliveryId,
        scope: input.text,
        evidence,
      };
      db.prepare("INSERT OR IGNORE INTO native_tool_final VALUES(1,?)").run(JSON.stringify(final));
      return JSON.parse(
        String(
          db.prepare("SELECT completion FROM native_tool_final WHERE slot=1").get()?.completion,
        ),
      );
    },
    disconnect() {
      db.exec("UPDATE native_tool_call SET lease=lease+1");
    },
    expire() {
      db.exec("UPDATE native_tool_call SET state='expired' WHERE state='open'");
    },
    connect(requestId: string | number = 1) {
      const lease = Number(row().lease);
      const { port1: provider, port2: bridge } = new MessageChannel();
      const { port1: outbound, port2: native } = new MessageChannel();
      // This channel belongs to the provider. Only receipt on this side changes its pending call.
      const acknowledgements = new Map<number, () => void>();
      let sequence = 0;
      native.on(
        "message",
        ({
          seq,
          expected,
          input,
        }: {
          seq: number;
          expected: ScopeToolAddress;
          input: TrialAnswerInput;
        }) => {
          const current = row(),
            original: ScopeToolAddress = JSON.parse(String(current.address));
          const checked = answerInputSchema.safeParse(input);
          if (
            current.lease === lease &&
            current.state === "open" &&
            same(expected, original) &&
            checked.success &&
            input.questionKey === trialQuestionKey(original.worker.binding)
          ) {
            const applied = db
              .prepare(
                "UPDATE native_tool_call SET received=?,state='answered' WHERE slot=1 AND lease=? AND address=? AND state='open' AND received IS NULL",
              )
              .run(JSON.stringify(checked.data), lease, String(current.address));
            if (applied.changes === 1)
              bridge.postMessage({
                jsonrpc: "2.0",
                id: requestId,
                result: { content: [{ type: "text", text: checked.data.text }] },
              });
          }
          native.postMessage(seq);
        },
      );
      outbound.on("message", (seq: number) => acknowledgements.get(seq)?.());
      native.unref();
      outbound.unref();
      provider.unref();
      bridge.unref();
      const observe = (): ScopeToolView => {
        const current = row(),
          actual: ScopeToolAddress = JSON.parse(String(current.address));
        if (current.lease !== lease) return { address: actual, state: "disconnected" };
        const input = received();
        if (input) return { address: actual, state: "answered", input };
        return { address: actual, state: current.state === "open" ? "open" : "expired" };
      };
      const endpoint: ScopeToolEndpoint = {
        observe,
        async replyIfOpen(expected, input, signal) {
          const current = observe();
          if (signal.aborted || current.state !== "open" || !same(current.address, expected))
            return;
          const seq = ++sequence;
          await new Promise<void>((resolve) => {
            const finish = () => {
              acknowledgements.delete(seq);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            acknowledgements.set(seq, finish);
            signal.addEventListener("abort", finish, { once: true });
            outbound.postMessage({ seq, expected, input });
          });
        },
      };
      return {
        endpoint,
        requestId,
        provider,
        bridge,
        close() {
          for (const finish of acknowledgements.values()) finish();
          outbound.close();
          native.close();
          provider.close();
          bridge.close();
        },
      };
    },
  };
}
