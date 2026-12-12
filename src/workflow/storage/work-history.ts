import {
  evolveCommit,
  type CommitId,
  type ProjectId,
  type WorkAggregate,
  type WorkId,
} from "../domain/index.js";
import { cancellationFold, type CancellationRecords } from "./cancellation-fold.js";
import type { EventReadMode, StoredWorkflowEvent } from "./event-codec.js";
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
  readonly cancellations: CancellationRecords;
}

/** Validate the limited transition set before passing a complete commit to the trusted fold. */
function applyOrdinaryCommit(works: Map<WorkId, StoredWork>, commit: VerifiedEventCommit): void {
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

function validatedCommits(
  bytes: Uint8Array,
  projectId: ProjectId,
  storeSetId: string,
  mode: EventReadMode,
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

type InterchangeMode = "ordinary" | "claims" | "with_cancellations";
type ReadMode = InterchangeMode | 3 | 4;

// A control observation does not advance a Work. Rebuild lagging projections with the same fold.
function fold(
  commits: readonly VerifiedEventCommit[],
  position: number,
  mode: InterchangeMode | "queue",
) {
  const works = new Map<WorkId, StoredWork>();
  const cancellations = cancellationFold(mode === "queue" ? "queue" : "interchange");
  let end = 0;
  for (const commit of commits.slice(1)) {
    if (end === position) break;
    end += commit.events.length;
    const event = commit.events[0];
    if (end > position || !event || event.type === "store_set_initialized")
      fail("store_set_diverged");
    if (event.type === "work_created" || event.type === "work_planning_started") {
      applyOrdinaryCommit(works, commit);
      continue;
    }
    if (
      commit.events.length !== 1 ||
      (mode === "claims" &&
        event.type !== "control_request_accepted" &&
        event.type !== "control_request_refused")
    )
      fail("unsupported_event_type");
    cancellations.apply(works, event);
  }
  if (end !== position) fail("store_set_diverged");
  return { works, cancellations: cancellations.records };
}

export function readHistory(
  bytes: Uint8Array,
  projectId: ProjectId,
  storeSetId: string,
  mode: ReadMode = "ordinary",
): WorkHistory {
  const commits = validatedCommits(
    bytes,
    projectId,
    storeSetId,
    mode === "ordinary" ? "ordinary" : mode === 4 ? "with_refusals" : "with_cancellations",
  );
  const events = commits.flatMap((c) => c.events);
  return {
    projectId,
    storeSetId,
    events,
    commits,
    ...fold(commits, events.length - 1, mode === 3 || mode === 4 ? "queue" : mode),
  };
}

export function readQueueHistory(
  bytes: Uint8Array,
  base: {
    readonly projectId: ProjectId;
    readonly storeSetId: string;
    readonly queueFormat?: 3 | 4;
  },
) {
  return readHistory(bytes, base.projectId, base.storeSetId, base.queueFormat ?? "ordinary");
}

/** A projection cursor must be the last event of a complete commit, including during repair. */
export function worksAt(history: WorkHistory, position: number): ReadonlyMap<WorkId, StoredWork> {
  return position === history.events.length - 1
    ? history.works
    : fold(history.commits, position, "queue").works;
}
