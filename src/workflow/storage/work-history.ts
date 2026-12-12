import {
  evolveCommit,
  type CommitId,
  type ProjectId,
  type WorkAggregate,
  type WorkId,
} from "../domain/index.js";
import type { StoredWorkflowEvent } from "./event-codec.js";
import { scanEventLog, type VerifiedEventCommit } from "./event-log.js";
import { fail } from "./store-files.js";

export interface StoredWork {
  readonly aggregate: WorkAggregate;
  readonly creationId: CommitId;
}

export interface WorkHistory {
  readonly projectId: ProjectId;
  readonly storeSetId: string;
  readonly events: readonly StoredWorkflowEvent[];
  readonly commits: readonly VerifiedEventCommit[];
  readonly works: ReadonlyMap<WorkId, StoredWork>;
}

/** Validate the limited transition set before passing a complete commit to the trusted fold. */
export function applyOrdinaryCommit(
  works: Map<WorkId, StoredWork>,
  commit: VerifiedEventCommit,
): void {
  const first = commit.events[0];
  if (!first || first.type === "store_set_initialized" || !first.workId) fail("invalid_work_state");
  const current = works.get(first.workId);
  const events = [];
  let draft = current?.aggregate.work.state === "DRAFT";
  for (const event of commit.events) {
    if (
      (event.type !== "work_created" && event.type !== "work_planning_started") ||
      event.workId !== first.workId ||
      event.correlationId !== (current?.aggregate.work.correlationId ?? first.correlationId)
    )
      fail("invalid_work_state");
    if (event.type === "work_created") {
      if (current || events.length !== 0) fail("invalid_work_state");
      draft = true;
    } else {
      if (!draft) fail("invalid_work_state");
      draft = false;
    }
    events.push(event);
  }
  const aggregate = evolveCommit(current?.aggregate, events);
  works.set(first.workId, { aggregate, creationId: current?.creationId ?? commit.id });
}

export function validatedCommits(
  bytes: Uint8Array,
  projectId: ProjectId,
  storeSetId: string,
  mode: "ordinary" | "with_cancellations",
): readonly VerifiedEventCommit[] {
  const scan = scanEventLog(bytes, projectId, mode);
  if (scan.issue) fail(scan.issue.code);
  const initial = scan.commits[0];
  const first = initial?.events[0];
  if (
    scan.interruptedLine ||
    scan.verifiedEnd !== bytes.length ||
    initial?.events.length !== 1 ||
    first?.type !== "store_set_initialized" ||
    first.payload.storeSetId !== storeSetId
  )
    fail("store_set_diverged");
  return scan.commits;
}

export function readHistory(
  bytes: Uint8Array,
  projectId: ProjectId,
  storeSetId: string,
): WorkHistory {
  const commits = validatedCommits(bytes, projectId, storeSetId, "ordinary");
  const works = new Map<WorkId, StoredWork>();
  for (const commit of commits.slice(1)) applyOrdinaryCommit(works, commit);
  return {
    projectId,
    storeSetId,
    events: commits.flatMap((c) => c.events),
    commits,
    works,
  };
}

/** A projection cursor must be the last event of a complete commit, including during repair. */
export function worksAt(history: WorkHistory, position: number): ReadonlyMap<WorkId, StoredWork> {
  if (position === history.events.length - 1) return history.works;
  const works = new Map<WorkId, StoredWork>();
  let end = 0;
  for (const commit of history.commits.slice(1)) {
    if (end === position) break;
    end += commit.events.length;
    if (end > position) fail("store_set_diverged");
    applyOrdinaryCommit(works, commit);
  }
  if (end !== position) fail("store_set_diverged");
  return works;
}
