import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { canonicalJson } from "../domain/index.js";
import type { StoredWorkflowEvent } from "./event-codec.js";
import { fail } from "./store-db-error.js";

function fields(event: StoredWorkflowEvent, position: number): SQLInputValue[] {
  const json = canonicalJson(event.payload);
  if (!json.ok) fail();
  return [
    event.id,
    event.type,
    event.projectId,
    event.type === "store_set_initialized" ? null : (event.workId ?? null),
    event.occurredAt,
    position,
    json.value,
  ];
}

export function insertObservation(
  db: DatabaseSync,
  event: StoredWorkflowEvent,
  position: number,
): void {
  db.prepare(
    `INSERT INTO event_observations
    (event_id, event_type, project_id, work_id, occurred_at, event_position, detail_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(...fields(event, position));
}

export function hasObservation(
  db: DatabaseSync,
  event: StoredWorkflowEvent,
  position: number,
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM event_observations WHERE event_id = ? AND event_type = ?
    AND project_id = ? AND work_id IS ? AND task_id IS NULL AND occurred_at = ?
    AND event_position = ? AND detail_json = ?`,
      )
      .get(...fields(event, position)),
  );
}
