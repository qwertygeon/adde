import type { ComparisonEvidence } from "../../../src/pilot/notion-orca/comparison.js";
import type { TrialDeliveredAnswer } from "../../../src/pilot/notion-orca/orca.js";

export function answerRollout(delivery: TrialDeliveredAnswer, evidence: ComparisonEvidence) {
  const {
    worker,
    nextTurn: { turnId, input },
  } = delivery;
  const message = JSON.stringify(input);
  const report = JSON.stringify({
    kind: "answer-report",
    key: worker.binding.dispatchKey,
    deliveryId: input.deliveryId,
    scope: input.text,
    ...evidence,
  });
  return {
    start: { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    raw: {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: message }] },
    },
    legacy: { type: "event_msg", payload: { type: "user_message", message } },
    paginated: {
      type: "event_msg",
      payload: {
        type: "item_completed",
        thread_id: worker.threadId,
        turn_id: turnId,
        item: {
          type: "UserMessage",
          id: "synthetic-user-item",
          content: [{ type: "text", text: message }],
        },
      },
    },
    final: {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: report }],
      },
    },
    complete: {
      type: "event_msg",
      payload: { type: "task_complete", turn_id: turnId, last_agent_message: report },
    },
  };
}
