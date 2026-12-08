import { describe, expect, it } from "vitest";
import { trialScopeAnswer } from "../../src/pilot/notion-orca/orca.js";
import { matchesTrialAnswer, readTrialAnswer } from "../../src/pilot/notion-orca/trial-answer.js";
import {
  id,
  binding,
  config,
  target,
  row,
  fixture,
  confirmation,
  submitted,
  confirmed,
  list,
  run,
  text,
  pageParent,
} from "./fixtures/phone-answer.js";

describe("read one phone answer for the open trial question", () => {
  const strict = {
    ...target,
    binding: { ...binding, answerConfirmation: "direct-comment" as const },
  };

  it("requires a later direct human comment even when the prepared row already has that person's identity", async () => {
    const f = fixture();
    f.state.comments = [];
    expect((await f.read()).status).toBe("verified");
    expect(await readTrialAnswer(config, strict, f.http)).toEqual({ status: "waiting" });
    f.answer.created_time = "2026-12-01T11:58:00Z";
    f.state.comments = [confirmation()];
    const checked = await readTrialAnswer(config, strict, f.http);
    expect(checked).toMatchObject({
      status: "verified",
      answer: {
        submitter: { kind: "person", userId: binding.authorizedUserId },
        confirmation: {
          commentId: id(11),
          submissionId: f.answer.id,
          userId: binding.authorizedUserId,
          createdAt: confirmed,
          rowAuthorId: binding.authorizedUserId,
          rowEditorId: binding.authorizedUserId,
          questionBlockId: target.questionBlockId,
          questionEditedAt: f.state.block.last_edited_time,
        },
      },
    });
    if (checked.status !== "verified" || !checked.answer.confirmation)
      throw Error("Missing fixture proof");
    const answer = checked.answer,
      proof = checked.answer.confirmation;
    for (const change of [
      { submissionId: id(81) },
      { userId: id(81) },
      { rowEditorId: id(81) },
      { rowAuthorId: id(81) },
      { questionBlockId: id(81) },
      { createdAt: submitted },
      { commentId: target.confirmationCommentId },
    ]) {
      expect(matchesTrialAnswer({ ...answer, confirmation: { ...proof, ...change } }, strict)).toBe(
        false,
      );
    }
    expect(
      matchesTrialAnswer(answer, { ...strict, receipt: { ...strict.receipt, runId: "other" } }),
    ).toBe(false);
    expect(
      matchesTrialAnswer(answer, { ...strict, attempt: { ...strict.attempt, attemptId: "other" } }),
    ).toBe(false);
    expect(matchesTrialAnswer({ ...answer, confirmation: undefined }, strict)).toBe(false);
    expect(matchesTrialAnswer(answer, target)).toBe(false);
    f.state.items.unshift(row(12));
    expect(await readTrialAnswer(config, strict, f.http, answer)).toEqual(checked);
    f.state.comments[0]!.id = id(82);
    expect(await readTrialAnswer(config, strict, f.http, answer)).toEqual({ status: "waiting" });
  });

  it.each([
    [
      "another commenter",
      (f) => {
        f.state.comments[0]!.created_by.id = id(82);
      },
    ],
    [
      "a comment on the original execution",
      (f) => {
        f.state.comments[0]!.parent = pageParent(binding.submissionId);
      },
    ],
    [
      "a comment on another answer",
      (f) => {
        f.state.comments[0]!.parent = pageParent(id(81));
      },
    ],
    [
      "another answer text",
      (f) => {
        f.state.comments[0]!.rich_text = [run("확인합니다")];
      },
    ],
    [
      "edited comment",
      (f) => {
        f.state.comments[0]!.last_edited_time = "2026-12-01T12:05:00Z";
      },
    ],
    [
      "linked comment",
      (f) => {
        f.state.comments[0]!.rich_text[0]!.text.link = { url: "https://invalid.example/" };
      },
    ],
    [
      "a comment before the question",
      (f) => {
        f.state.block.last_edited_time = confirmed;
      },
    ],
    [
      "a comment no later than the last row edit",
      (f) => {
        f.answer.last_edited_time = confirmed;
      },
    ],
    [
      "another row editor",
      (f) => {
        f.answer.last_edited_by.id = id(81);
      },
    ],
    [
      "a different work relation",
      (f) => {
        f.answer.properties.work.relation = [{ id: id(81) }];
      },
    ],
    [
      "another question version",
      (f) => {
        f.answer.properties.version.number = 2;
      },
    ],
    [
      "two confirming comments",
      (f) => {
        f.state.comments.push({ ...confirmation(), id: id(82) });
      },
    ],
    [
      "an account returned as a bot",
      (f) => {
        f.state.userKind = () => "bot";
      },
    ],
  ] satisfies [string, (f: ReturnType<typeof fixture>) => void][])(
    "holds a prepared person's row with %s",
    async (_name, change) => {
      const f = fixture();
      change(f);
      expect(await readTrialAnswer(config, strict, f.http)).toEqual({ status: "waiting" });
    },
  );

  it("keeps the actual bot and the person who confirmed its answer separately under the strict binding", async () => {
    const f = fixture();
    f.answer.created_by.id = id(10);
    f.answer.last_edited_by.id = id(10);
    expect(await readTrialAnswer(config, strict, f.http)).toMatchObject({
      status: "verified",
      answer: {
        submitter: {
          kind: "confirmed-bot",
          botId: id(10),
          userId: binding.authorizedUserId,
          commentId: id(11),
        },
        confirmation: {
          rowAuthorId: id(10),
          rowEditorId: id(10),
          userId: binding.authorizedUserId,
          commentId: id(11),
        },
      },
    });
  });
  it("uses the allowed person's unchanged copy and the original paragraph after exhausting the inbox", async () => {
    const f = fixture();
    const duplicate = row(14);
    f.state.items.unshift(duplicate);
    expect(await f.read()).toEqual({
      status: "verified",
      answer: {
        submissionId: id(9),
        pageId: binding.pageId,
        questionKey: target.question.key,
        version: 1,
        text: trialScopeAnswer,
        createdAt: submitted,
        editedAt: submitted,
        submitter: { kind: "person", userId: binding.authorizedUserId },
      },
    });
    expect(f.calls.slice(-4)).toEqual([
      "GET /v1/users/" + binding.authorizedUserId,
      "GET /v1/pages/" + id(9),
      "GET /v1/pages/" + binding.pageId,
      "GET /v1/blocks/" + target.questionBlockId,
    ]);
  });
  it("pins an automation answer to the authorized person's later direct comment on that answer row", async () => {
    const f = fixture();
    f.answer.created_by.id = id(10);
    expect(await f.read()).toMatchObject({
      status: "verified",
      answer: {
        submissionId: id(9),
        submitter: {
          kind: "confirmed-bot",
          botId: id(10),
          userId: binding.authorizedUserId,
          commentId: id(11),
        },
      },
    });
  });
  it.each([
    [
      "another work",
      (r) => {
        r.properties.work.relation = [{ id: id(60) }];
      },
    ],
    [
      "more relations",
      (r) => {
        r.properties.work.has_more = true;
      },
    ],
    [
      "two relations",
      (r) => {
        r.properties.work.relation.push({ id: id(20) });
      },
    ],
    [
      "foreign source",
      (r) => {
        r.parent.data_source_id = id(61);
      },
    ],
    [
      "run instead of answer",
      (r) => {
        r.properties.kind.select.name = "실행 요청";
      },
    ],
    [
      "draft",
      (r) => {
        r.properties.status.status.name = "초안";
      },
    ],
    [
      "archived",
      (r) => {
        r.is_archived = true;
      },
    ],
    [
      "wrong key",
      (r) => {
        r.properties.key = text("key%3F", "different");
      },
    ],
    [
      "stale version",
      (r) => {
        r.properties.version.number = 0;
      },
    ],
    [
      "another answer",
      (r) => {
        r.properties.copy = text("copy", "include other files");
      },
    ],
    [
      "linked text",
      (r) => {
        r.properties.copy.rich_text[0]!.text.link = { url: "https://invalid.example/" };
      },
    ],
    [
      "unapproved person",
      (r) => {
        r.created_by.id = id(30);
      },
    ],
    [
      "edited person row",
      (r) => {
        r.last_edited_time = confirmed;
      },
    ],
    [
      "before the question",
      (r) => {
        r.created_time = r.last_edited_time = "2026-11-30T12:00:00Z";
      },
    ],
    [
      "original submission reused",
      (r) => {
        r.id = binding.submissionId;
      },
    ],
    [
      "another editor at the same timestamp",
      (r) => {
        r.last_edited_by.id = id(31);
      },
    ],
    [
      "partial copied answer",
      (r) => {
        Object.assign(r.properties.copy, { has_more: true });
      },
    ],
  ] satisfies [string, (item: ReturnType<typeof row>) => void][])(
    "ignores %s",
    async (_name, change) => {
      const f = fixture();
      change(f.answer);
      expect(await f.read()).toEqual({ status: "waiting" });
    },
  );
  it.each([
    [
      "another submitter",
      (c) => {
        c.created_by.id = id(31);
      },
    ],
    [
      "comment on execution submission",
      (c) => {
        c.parent = pageParent(binding.submissionId);
      },
    ],
    [
      "comment on work page",
      (c) => {
        c.parent = pageParent(binding.pageId);
      },
    ],
    [
      "stale confirmation",
      (c) => {
        c.created_time = c.last_edited_time = submitted;
      },
    ],
    [
      "edited comment",
      (c) => {
        c.last_edited_time = "2026-12-01T12:05:00Z";
      },
    ],
    [
      "generic confirmation",
      (c) => {
        c.rich_text = [run("확인합니다")];
      },
    ],
  ] satisfies [string, (comment: ReturnType<typeof confirmation>) => void][])(
    "withholds an automated submission with %s",
    async (_name, change) => {
      const f = fixture();
      f.answer.created_by.id = id(10);
      change(f.state.comments[0]!);
      expect(await f.read()).toEqual({ status: "waiting" });
    },
  );
  it("withholds partial results, ambiguous duplicates, stale direct reads and changed questions", async () => {
    for (const change of [
      (f) => {
        f.state.finalPage = () => ({ ...list([]), request_status: { type: "incomplete" } });
      },
      (f) => {
        f.state.finalPage = () => list([f.answer]);
      },
      (f) => {
        f.state.direct = () => row(42);
      },
      (f) => {
        f.state.direct = () => ({ ...f.answer, last_edited_time: confirmed });
      },
      (f) => {
        f.state.block.parent = pageParent(id(42));
      },
      (f) => {
        f.state.block.paragraph.rich_text = [run("새 질문")];
      },
      (f) => {
        f.state.schema.properties.작업.relation.data_source_id = id(42);
      },
      (f) => {
        f.state.workSource = id(42);
      },
    ] satisfies ((f: ReturnType<typeof fixture>) => void)[]) {
      const f = fixture();
      change(f);
      expect(await f.read()).toEqual({ status: "incomplete" });
    }
  });
});
