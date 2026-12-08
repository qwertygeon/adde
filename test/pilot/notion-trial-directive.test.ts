import * as sqlite from "node:sqlite";
import { describe, it, expect, vi } from "vitest";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import {
  readTrialDirectives,
  receiveTrialDirectives,
} from "../../src/pilot/notion-orca/trial-directive.js";
import type {
  CompletedTrialConversation,
  ContinuationPlace,
  ContinuationInput,
  TrialContinuationHost,
} from "../../src/pilot/notion-orca/trial-continuation.js";
import { config, id, run } from "./fixtures/phone-answer.js";
import { directiveFixture, sampleDirectiveTarget as target } from "./fixtures/phone-directive.js";
describe("Notion additional instruction intake", () => {
  it("rechecks the original result and requires the authorized person's own confirmation on an automation row", async () => {
    const f = directiveFixture(target);
    f.row.created_by.id = id(77);
    f.row.last_edited_by.id = id(77);
    expect(await readTrialDirectives(config, target, f.http)).toMatchObject([
      { submitter: { kind: "confirmed-bot", commentId: f.comment.id }, text: f.body },
    ]);
    f.state.includeComment = false;
    expect(await readTrialDirectives(config, target, f.http)).toEqual([]);
    f.state.includeComment = true;
    f.comment.parent.page_id = id(99);
    expect(await readTrialDirectives(config, target, f.http)).toEqual([]);
  });
  it.each([
    "different-person",
    "edited",
    "old-result",
    "old-instruction",
    "wrong-block",
    "multiple-work",
    "partial-work",
    "early",
    "invalid-time",
    "answer",
  ])("does not accept %s", async (reason) => {
    const f = directiveFixture(target),
      r = f.row,
      p = r.properties;
    if (reason === "different-person") r.created_by.id = id(78);
    if (reason === "edited") r.last_edited_time = "2026-12-02T12:04:00.050Z";
    if (reason === "old-result") p.v.number++;
    if (reason === "old-instruction") p.instruction.number++;
    if (reason === "wrong-block") p.block.rich_text = [run(id(99))];
    if (reason === "multiple-work") p.work.relation.push({ id: id(99) });
    if (reason === "partial-work") p.work.has_more = true;
    if (reason === "early") r.created_time = r.last_edited_time = "2026-12-02T12:02:00Z";
    if (reason === "invalid-time") r.created_time = "yesterday";
    if (reason === "answer") p.kind.select.name = "답변 제출";
    expect(await readTrialDirectives(config, target, f.http)).toEqual([]);
  });
  it.each([
    "edited-result",
    "moved-result",
    "trashed-heading",
    "repeated-block",
    "wrong-source",
    "incomplete-query",
    "edited-after-query",
  ])("holds %s", async (reason) => {
    const f = directiveFixture(target);
    if (reason === "edited-result") f.result.paragraph.rich_text = [run("changed")];
    if (reason === "moved-result") f.result.parent.page_id = id(90);
    if (reason === "trashed-heading") f.state.heading.in_trash = true;
    if (reason === "repeated-block") f.state.heading.id = f.result.id;
    if (reason === "wrong-source") f.state.workSource = id(88);
    if (reason === "incomplete-query") f.state.incomplete = true;
    if (reason === "edited-after-query") {
      f.state.direct = structuredClone(f.row);
      f.state.direct.properties.text.rich_text = [run("altered")];
    }
    expect(await readTrialDirectives(config, target, f.http)).toBeUndefined();
  });
  it("resumes the saved copy when a busy submission disappears and rechecks the result before exposing a body", async () => {
    const db = openWorkflowDatabase(sqlite, ":memory:");
    try {
      const p = target.publication,
        f = directiveFixture(target);
      const origin: CompletedTrialConversation = {
        attempt: p.attempt,
        receipt: p.receipt,
        pageId: p.binding.pageId,
        ownerId: p.binding.authorizedUserId,
        requestId: p.binding.submissionId,
        result: {
          blockId: p.resultBlockId,
          version: 1,
          text: target.text,
          turnId: "original-turn",
        },
        threadId: "original",
        terminal: "term_f",
        hostId: "host",
        incarnationId: "instance",
        workClosed: true,
        environment: {
          providerAccount: "fixture",
          effectivePermissions: "fixture-ro",
          filesDigest: "a".repeat(64),
        },
      };
      const place: ContinuationPlace = {
        route: "idle",
        originAttempt: origin.attempt,
        originReceipt: origin.receipt,
        hostId: origin.hostId,
        incarnationId: origin.incarnationId,
        terminal: origin.terminal,
        threadId: origin.threadId,
        headTurnId: origin.result.turnId,
        environment: origin.environment,
        result: origin.result,
        lease: "fixture",
      };
      let busy = true,
        input: ContinuationInput | undefined;
      const bodies: string[] = [];
      const host: TrialContinuationHost = {
        locate: async () => (busy ? { route: "busy" } : place),
        unconsumedAt: async (t) => t,
        input: async () => input,
        report: async () => undefined,
        acceptIfCurrent: async (ticket, body) => {
          const text = body();
          bodies.push(text);
          input = {
            ticket,
            role: "user",
            turnId: "next",
            parentTurnId: origin.result.turnId,
            text,
          };
          return "accepted";
        },
      };
      const check = () => receiveTrialDirectives(db, config, target, origin, host, f.http);
      expect(await check()).toMatchObject({
        count: 1,
        dispositions: [{ status: "waiting-for-idle" }],
      });
      f.state.rows = [];
      busy = false;
      const locate = host.locate;
      host.locate = vi.fn(async (arg) => {
        const current = await locate(arg);
        f.result.paragraph.rich_text = [run("concurrent edit")];
        return current;
      });
      expect(await check()).toMatchObject({
        count: 1,
        dispositions: [{ status: "delivery-pending" }],
      });
      expect(bodies).toEqual([]);
      host.locate = locate;
      host.unconsumedAt = async (t) => t;
      f.result.paragraph.rich_text = [run(target.text)];
      const originalTime = f.result.last_edited_time;
      f.result.last_edited_time = "2026-12-02T12:09:00Z";
      expect(await check()).toMatchObject({ dispositions: [{ status: "delivery-pending" }] });
      expect(bodies).toEqual([]);
      f.result.last_edited_time = originalTime;
      expect(await check()).toMatchObject({ count: 1, dispositions: [{ status: "continued" }] });
      expect(await check()).toMatchObject({ count: 1, dispositions: [{ status: "continued" }] });
      expect(bodies).toEqual([f.body]);
    } finally {
      db.close();
    }
  });
  it("preserves the first immutable copy and holds contradictory evidence for the same submission across reads", async () => {
    const db = openWorkflowDatabase(sqlite, ":memory:"),
      f = directiveFixture(target);
    try {
      const check = () =>
        receiveTrialDirectives(
          db,
          config,
          target,
          undefined,
          { locate: async () => ({ route: "busy" }) },
          f.http,
        );
      expect(await check()).toMatchObject({
        count: 1,
        dispositions: [{ status: "cannot-resume-original" }],
      });
      f.row.properties.text.rich_text = [run("다른 문구")];
      const blocked = {
        count: 1,
        dispositions: [{ status: "held", reason: "conflicting-submission" }],
      };
      expect(await check()).toMatchObject(blocked);
      f.state.rows = [];
      expect(await check()).toMatchObject(blocked);
      const stored = db.prepare("SELECT copy FROM notion_trial_directive_intake").get();
      expect(JSON.parse(String(stored?.copy)).text).toBe(f.body);
    } finally {
      db.close();
    }
  });
});
