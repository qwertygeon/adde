import { describe, expect, it } from "vitest";
import {
  createWork,
  executeCommand,
  parseProjectId,
  type WorkSource,
} from "../../src/workflow/domain/index.js";
import {
  prepareEventCommit,
  scanEventLog,
  type EventLogError,
} from "../../src/workflow/storage/event-log.js";
import { at, entityId, mustCommit, mustOk, testDeps } from "./domain/helpers/fixtures.js";

const project = mustOk(parseProjectId("prj_Storage"));
const foreignProject = mustOk(parseProjectId("prj_Other"));
const actor = { kind: "user", id: "local" } as const;
const now = at("2026-12-12T00:34:56.789Z");

function workEvents(seed: string, source: WorkSource = { kind: "cli" }) {
  const deps = testDeps(seed);
  const created = mustCommit(
    createWork(deps, {
      kind: "create_work",
      projectId: project,
      source,
      title: "업무 π",
      objective: "한 개의 결과\n🙂",
      correlationId: `correlation-${seed}`,
      meta: { now, actorSource: "human_local", actor, causationId: "request-origin" },
    }),
  );
  const planned = mustCommit(
    executeCommand(deps, created.aggregate, {
      kind: "start_planning",
      expectedRevision: created.aggregate.work.revision,
      meta: { now, actorSource: "adde_self" },
    }),
  );
  const creation = created.commit.events[0];
  const planning = planned.commit.events[0];
  if (creation?.type !== "work_created" || planning?.type !== "work_planning_started") {
    throw new Error("unexpected fixture events");
  }
  return { creation, planning };
}

function line(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value) + "\n", "utf8");
}

const sources: readonly WorkSource[] = [
  { kind: "cli" },
  { kind: "markdown", documentId: "일지:업무" },
  { kind: "spawn", causingTaskId: entityId("task", "tsk_Origin") },
];

describe("v2 event commit bytes", () => {
  it.each(sources)("round trips real Work events from $kind", (source) => {
    const { creation, planning } = workEvents("Roundtrip", source);
    const first = mustOk(prepareEventCommit([creation], project));
    const second = mustOk(prepareEventCommit([planning], project));
    const bytes = Buffer.concat([first.bytes, second.bytes]);
    expect(first.bytes.at(-1)).toBe(0x0a);
    expect(first.bytes.length).toBeGreaterThan(first.bytes.toString("utf8").length);
    expect(scanEventLog(bytes, project)).toEqual({
      commits: [
        { id: creation.commit.id, events: [creation], start: 0, end: first.bytes.length },
        {
          id: planning.commit.id,
          events: [planning],
          start: first.bytes.length,
          end: bytes.length,
        },
      ],
      verifiedEnd: bytes.length,
      interruptedLine: null,
      issue: null,
    });
  });

  it.each([
    ["2026-12-12T00:34:56Z", "2026-12-12T00:34:56.000Z"],
    ["2026-12-12T00:34:56.1Z", "2026-12-12T00:34:56.100Z"],
    ["2026-12-12T00:34:56.12Z", "2026-12-12T00:34:56.120Z"],
    ["2026-12-12T00:34:56.123Z", "2026-12-12T00:34:56.123Z"],
  ])("encodes %s as canonical UTC", (occurredAt, expected) => {
    const { creation } = workEvents("Utc");
    const prepared = mustOk(prepareEventCommit([{ ...creation, occurredAt }], project));
    expect(prepared.bytes.toString("utf8")).toContain(`"occurredAt":"${expected}"`);
    expect(Date.parse(expected)).toBe(Date.parse(occurredAt));
    expect(scanEventLog(prepared.bytes, project).commits[0]?.events[0]?.occurredAt).toBe(expected);
  });

  it.each(["2026-12-12T00:34:56.123+00:00", "2026-12-12T00:34:56.1234Z"])(
    "refuses a timestamp outside the UTC input format %s",
    (occurredAt) => {
      const { creation } = workEvents("UtcInvalid");
      const event = { ...creation, occurredAt };
      expect(prepareEventCommit([event], project)).toEqual({
        ok: false,
        error: "invalid_envelope",
      });
      expect(scanEventLog(line(event), project).issue).toEqual({
        code: "invalid_envelope",
        offset: 0,
      });
    },
  );

  it("accepts one complete commit containing supported events from multiple Works", () => {
    const a = workEvents("MultiA").creation;
    const b = workEvents("MultiB").creation;
    const first = { ...a, commit: { ...a.commit, index: 1, count: 2 } };
    const second = { ...b, commit: { ...first.commit, index: 2 } };
    const prepared = mustOk(prepareEventCommit([first, second], project));
    expect(scanEventLog(prepared.bytes, project)).toEqual({
      commits: [
        { id: first.commit.id, start: 0, end: prepared.bytes.length, events: [first, second] },
      ],
      verifiedEnd: prepared.bytes.length,
      interruptedLine: null,
      issue: null,
    });
  });

  it("rejects input getters without invoking them", () => {
    const { creation } = workEvents("Getter");
    let calls = 0;
    const bad = {
      ...creation,
      get payload() {
        calls += 1;
        return creation.payload;
      },
    };
    expect(prepareEventCommit([bad], project)).toEqual({ ok: false, error: "invalid_envelope" });
    expect(calls).toBe(0);
  });

  it("rejects one incomplete commit or multiple complete commits in one preparation", () => {
    const { creation, planning } = workEvents("Prep");
    const event = { ...creation, commit: { ...creation.commit, count: 2 } };
    expect(prepareEventCommit([event], project)).toEqual({ ok: false, error: "incomplete_commit" });
    expect(prepareEventCommit([creation, planning], project)).toEqual({
      ok: false,
      error: "invalid_commit_order",
    });
  });
});

describe("single-segment event log verification", () => {
  const { creation, planning } = workEvents("Segment");
  const prefix = line(creation);

  it.each(["2026-12-12T00:34:56Z", "2026-12-12T00:34:56.1Z", "2026-12-12T00:34:56.12Z"])(
    "stops before a complete line containing noncanonical UTC %s",
    (occurredAt) => {
      const input = Buffer.concat([prefix, line({ ...planning, occurredAt }), line(planning)]);
      expect(scanEventLog(input, project)).toEqual({
        commits: [{ id: creation.commit.id, events: [creation], start: 0, end: prefix.length }],
        verifiedEnd: prefix.length,
        interruptedLine: null,
        issue: { code: "invalid_envelope", offset: prefix.length },
      });
    },
  );

  it("leaves valid JSON without a physical LF as a copy of the interrupted line", () => {
    const tail = line(planning).subarray(0, -1);
    const bytes = Buffer.concat([prefix, tail]);
    const scan = scanEventLog(bytes, project);
    bytes.fill(0);
    expect(scan.commits).toHaveLength(1);
    expect(scan.verifiedEnd).toBe(prefix.length);
    expect(scan.issue).toBeNull();
    expect(scan.interruptedLine).toEqual({ offset: prefix.length, bytes: tail });
  });

  it("leaves a split UTF-8 character untouched in an interrupted line", () => {
    const encoded = line(workEvents("Tail").creation);
    const start = encoded.indexOf(Buffer.from("🙂"));
    expect(start).toBeGreaterThan(0);
    const cut = encoded.subarray(0, start + 1);
    expect(scanEventLog(Buffer.concat([prefix, cut]), project)).toMatchObject({
      verifiedEnd: prefix.length,
      issue: null,
      interruptedLine: { offset: prefix.length, bytes: cut },
    });
  });

  it("stops on malformed complete JSON and on invalid complete UTF-8", () => {
    const invalidUtf8 = Buffer.from([0x22, 0xc3, 0x22, 0x0a]);
    for (const [bad, code] of [
      [Buffer.from("{\n"), "invalid_json"],
      [invalidUtf8, "invalid_utf8"],
    ] as const) {
      const scan = scanEventLog(Buffer.concat([prefix, bad, line(planning)]), project);
      expect(scan.commits).toHaveLength(1);
      expect(scan.verifiedEnd).toBe(prefix.length);
      expect(scan.interruptedLine).toBeNull();
      expect(scan.issue).toEqual({ code, offset: prefix.length });
    }
  });

  it("holds a pending commit when its second record lacks LF or is malformed", () => {
    const first = line({ ...planning, commit: { ...planning.commit, count: 2 } });
    const second = line({
      ...workEvents("Pending").creation,
      commit: { ...planning.commit, index: 2, count: 2 },
    });
    const beforeEnd = Buffer.concat([prefix, first]);
    const noLf = second.subarray(0, -1);
    const interrupted = scanEventLog(Buffer.concat([beforeEnd, noLf]), project);
    expect(interrupted.commits).toHaveLength(1);
    expect(interrupted.verifiedEnd).toBe(prefix.length);
    expect(interrupted.interruptedLine).toEqual({ offset: beforeEnd.length, bytes: noLf });
    expect(interrupted.issue).toEqual({ code: "incomplete_commit", offset: prefix.length });
    expect(scanEventLog(beforeEnd, project).issue).toEqual(interrupted.issue);

    const corrupted = scanEventLog(Buffer.concat([beforeEnd, Buffer.from("{\n"), second]), project);
    expect(corrupted.commits).toHaveLength(1);
    expect(corrupted.verifiedEnd).toBe(prefix.length);
    expect(corrupted.issue).toEqual({ code: "invalid_json", offset: beforeEnd.length });
  });

  it("rejects a duplicate event ID even when the positions would fill the commit", () => {
    const first = { ...planning, commit: { ...planning.commit, count: 2 } };
    const duplicate = { ...first, commit: { ...first.commit, index: 2 } };
    const firstLine = line(first);
    const scan = scanEventLog(Buffer.concat([prefix, firstLine, line(duplicate)]), project);
    expect(scan.commits).toHaveLength(1);
    expect(scan.verifiedEnd).toBe(prefix.length);
    expect(scan.issue).toEqual({
      code: "duplicate_event_id",
      offset: prefix.length + firstLine.length,
    });
    expect(prepareEventCommit([first, duplicate], project)).toEqual({
      ok: false,
      error: "duplicate_event_id",
    });
  });

  it("stops when a previously verified commit ID is reused", () => {
    const repeated = { ...planning, commit: creation.commit };
    expect(scanEventLog(Buffer.concat([prefix, line(repeated)]), project)).toMatchObject({
      verifiedEnd: prefix.length,
      issue: { code: "repeated_commit_id", offset: prefix.length },
    });
  });

  const badRecords: readonly [string, unknown, EventLogError][] = [
    ["actor source missing", { ...planning, actorSource: undefined }, "invalid_envelope"],
    [
      "actor has unrelated keys",
      { ...planning, actor: { ...actor, sid: "other" } },
      "invalid_envelope",
    ],
    ["commit missing", { ...planning, commit: undefined }, "invalid_commit_position"],
    ["work ID missing", { ...planning, workId: undefined }, "invalid_envelope"],
    ["project ID missing", { ...planning, projectId: undefined }, "invalid_envelope"],
    ["other project", { ...planning, projectId: foreignProject }, "project_mismatch"],
    ["project slug", { ...planning, projectId: "unbranded" }, "invalid_envelope"],
    ["unknown version", { ...planning, schemaVersion: 2 }, "unsupported_version"],
    ["unknown type", { ...planning, type: "task_created" }, "unsupported_event_type"],
    ["group marker present", { ...planning, group: { id: "unknown" } }, "invalid_envelope"],
    ["unexpected Task membership", { ...planning, taskId: "tsk_Unexpected" }, "invalid_envelope"],
    [
      "starts at a wrong index",
      { ...planning, commit: { ...planning.commit, index: 2, count: 2 } },
      "invalid_commit_order",
    ],
    [
      "unexpected plan payload",
      { ...planning, payload: { protected: "raw private value" } },
      "invalid_payload",
    ],
    [
      "occurrence source unsupported",
      { ...creation, payload: { ...creation.payload, source: { kind: "definition_occurrence" } } },
      "invalid_payload",
    ],
    [
      "payload Work mismatch",
      { ...creation, payload: { ...creation.payload, workId: "wrk_Unmatched" } },
      "invalid_payload",
    ],
    [
      "payload project mismatch",
      { ...creation, payload: { ...creation.payload, projectId: foreignProject } },
      "invalid_payload",
    ],
    [
      "payload correlation mismatch",
      { ...creation, payload: { ...creation.payload, correlationId: "different" } },
      "invalid_payload",
    ],
  ];

  it.each(badRecords)("stops at an LF-complete record when %s", (_name, bad, code) => {
    const scan = scanEventLog(Buffer.concat([prefix, line(bad), line(planning)]), project);
    expect(scan.commits).toHaveLength(1);
    expect(scan.verifiedEnd).toBe(prefix.length);
    expect(scan.issue).toEqual({ code, offset: prefix.length });
  });

  it.each([
    ["schemaVersion", "1.0000000000000000001", "invalid_envelope"],
    ["index", "1.0000000000000000001", "invalid_commit_position"],
    ["count", "9007199254740991.2", "invalid_commit_position"],
    ["completionPolicyVersion", "1e0", "invalid_payload"],
  ])("rejects an inexact stored integer token for %s", (field, token, code) => {
    expect(Number.isSafeInteger(Number(token))).toBe(true);
    const original = prefix.toString("utf8");
    const changed = original.replace(`"${field}":1`, `"${field}":${token}`);
    expect(changed).not.toBe(original);
    expect(scanEventLog(Buffer.from(changed), project).issue).toEqual({ code, offset: 0 });
  });
});
