import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { WorkRecord } from "../domain/index.js";
import { fail } from "./store-files.js";
import { hasObservation, insertObservation } from "./store-observations.js";
import {
  createSchema,
  one,
  schemaVersion,
  SCHEMA_VERSION,
  withinTransaction,
} from "./store-schema.js";
import { worksAt, type WorkHistory } from "./work-history.js";

function fields(work: WorkRecord): SQLInputValue[] {
  const source = work.source;
  if (source.kind === "definition_occurrence") fail("unsupported_work_commit");
  const ref =
    source.kind === "markdown"
      ? source.documentId
      : source.kind === "spawn"
        ? source.causingTaskId
        : source.kind === "notion_submission"
          ? source.receiptId
          : null;
  return [
    work.id,
    work.projectId,
    work.state,
    work.title,
    work.objective,
    source.kind,
    ref,
    work.planRevision,
    work.completionPolicyVersion,
    work.revision,
    work.correlationId,
    work.createdAt,
    work.updatedAt,
  ];
}

function checkRows(db: DatabaseSync, history: WorkHistory, position: number): void {
  const works = position < 0 ? new Map() : worksAt(history, position);
  if (
    one(db, "SELECT count(*) AS n FROM works")?.["n"] !== BigInt(works.size) ||
    one(db, "SELECT count(*) AS n FROM event_observations")?.["n"] !== BigInt(position + 1)
  ) {
    fail("store_set_diverged");
  }
  for (let i = 0; i <= position; i++) {
    const event = history.events[i];
    if (!event || !hasObservation(db, event, i)) fail("store_set_diverged");
  }
  const matches = db.prepare(`SELECT 1 FROM works
    WHERE id = ? AND project_id = ? AND state = ? AND title = ? AND objective = ?
    AND source_kind = ? AND source_ref IS ? AND plan_revision = ? AND completion_policy_version = ?
    AND revision = ? AND correlation_id = ? AND created_at = ? AND updated_at = ?
    AND definition_id IS NULL AND definition_revision IS NULL AND occurrence_id IS NULL
    AND pending_proposal_id IS NULL AND pending_decision_json IS NULL`);
  for (const { aggregate } of works.values()) {
    if (!matches.get(...fields(aggregate.work))) fail("store_set_diverged");
  }
}

/** Check the real rows, not just the cursor. A valid lagging prefix is repairable. */
function positionInSnapshot(db: DatabaseSync, history: WorkHistory): number {
  const version = schemaVersion(db, "projection");
  if (version === 0) return -1;
  if (version !== SCHEMA_VERSION) fail("startup_required");
  const meta = one(
    db,
    `SELECT schema_version, project_id, store_set_id, last_event_id,
    last_commit_id, last_event_position, disabled_at, disabled_reason FROM projection_meta LIMIT 2`,
  );
  if (!meta) {
    checkRows(db, history, -1);
    return -1;
  }
  const position = meta["last_event_position"];
  if (typeof position !== "bigint" || position < 0n || position >= BigInt(history.events.length)) {
    fail("store_set_diverged");
  }
  const event = history.events[Number(position)];
  if (
    !event ||
    event.commit.index !== event.commit.count ||
    meta["schema_version"] !== 2n ||
    meta["project_id"] !== history.projectId ||
    meta["store_set_id"] !== history.storeSetId ||
    meta["last_event_id"] !== event.id ||
    meta["last_commit_id"] !== event.commit.id ||
    meta["disabled_at"] !== null ||
    meta["disabled_reason"] !== null
  )
    fail("store_set_diverged");
  checkRows(db, history, Number(position));
  return Number(position);
}

export function projectionPosition(db: DatabaseSync, history: WorkHistory): number {
  return withinTransaction(db, "BEGIN", () => positionInSnapshot(db, history));
}

/** Advance an absent, behind, or already applied read model in one transaction. */
export function projectHistory(db: DatabaseSync, history: WorkHistory): void {
  withinTransaction(db, "BEGIN IMMEDIATE", () => {
    if (schemaVersion(db, "projection") === 0) createSchema(db, "projection");
    const prior = positionInSnapshot(db, history);
    const last = history.events.at(-1);
    if (!last) fail("invalid_work_state");
    if (prior === history.events.length - 1) return;
    const changed = new Set<WorkRecord>();
    for (const [index, event] of history.events.entries()) {
      if (index <= prior) continue;
      insertObservation(db, event, index);
      if (
        event.type !== "store_set_initialized" &&
        event.type !== "control_request_accepted" &&
        event.type !== "control_request_refused" &&
        event.type !== "control_request_completed"
      ) {
        const work = event.workId && history.works.get(event.workId);
        if (!work) fail("invalid_work_state");
        changed.add(work.aggregate.work);
      }
    }
    const save = db.prepare(`INSERT INTO works
      (id, project_id, state, title, objective, source_kind, source_ref, plan_revision,
       completion_policy_version, revision, correlation_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state, revision=excluded.revision,
        updated_at=excluded.updated_at`);
    for (const work of changed) save.run(...fields(work));
    db.prepare(
      `INSERT INTO projection_meta (singleton, schema_version, project_id, store_set_id,
      last_event_id, last_event_position, last_commit_id) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET last_event_id=excluded.last_event_id,
      last_event_position=excluded.last_event_position, last_commit_id=excluded.last_commit_id`,
    ).run(
      SCHEMA_VERSION,
      history.projectId,
      history.storeSetId,
      last.id,
      history.events.length - 1,
      last.commit.id,
    );
    if (positionInSnapshot(db, history) !== history.events.length - 1) fail("store_set_diverged");
  });
}
