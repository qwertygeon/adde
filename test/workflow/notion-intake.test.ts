import { createNotionIntake } from "../../src/workflow/storage/notion-intake.js";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  recoverWorkStore,
  commitWork,
  findWorkSubmission,
  linkWorkSubmission,
} from "../../src/workflow/storage/work-store.js";
import {
  upgradeControlQueue,
  upgradeRefusalQueue,
} from "../../src/workflow/storage/work-store-session.js";
import { createWork, contentHashOf, parseProjectId } from "../../src/workflow/domain/index.js";
import { at, mustOk, testDeps } from "./domain/helpers/fixtures.js";
import { database, now, original, projectId, sqlite, newWork } from "./helpers/control-store.js";
import {
  automatedRow,
  initialPage,
  initialRow,
  notionFixture,
  registration,
} from "./helpers/notion-intake.js";

describe("registered initial submissions", () => {
  it("keeps the instruction and account in one receipt and creates only a draft", async (t) => {
    const s = await notionFixture(t);
    const { workId, commitId, kind, receipt } = mustOk(await s.intake().poll("first"));
    expect(kind).toBe("committed");
    expect(receipt).toMatchObject({
      ...original,
      submissionId: "first",
      evidence: expect.any(String),
      workId,
      commitId,
      projectId,
      fingerprint: initialRow().fingerprint,
    });
    const state = await s.read();
    expect(state.works).toHaveLength(1);
    const source = state.works[0]!.work.source;
    expect(source).toStrictEqual({
      kind: "notion_submission",
      receiptId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(state.works[0]!.work).toMatchObject({
      state: "DRAFT",
      id: workId,
      correlationId: workId,
    });
    expect(s.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 0, pending: 0 });
    expect(s.diagnostics).toEqual([]);
    const lines = (await readFile(s.log, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    const line = lines[1]!;
    expect(line).not.toContain(original.submitterId);
    expect(line).not.toContain(original.instruction.trim());
    expect(line).not.toContain(original.inboxId);
    const event = JSON.parse(line) as Record<string, unknown>;
    expect(event).toMatchObject({
      type: "work_created",
      actorSource: "adde_self",
      occurredAt: original.receivedAt,
      commit: { id: commitId, count: 1 },
      payload: { source },
    });
    expect(event).not.toHaveProperty("actor");
    expect(event).not.toHaveProperty("causationId");
    expect(
      database(s.projection, (db) =>
        db.prepare("SELECT source_kind,source_ref FROM works WHERE id=?").get(workId),
      ),
    ).toEqual({
      source_kind: "notion_submission",
      source_ref: source.kind === "notion_submission" && source.receiptId,
    });
    expect(
      createWork(testDeps("generic"), {
        kind: "create_work",
        source,
        projectId,
        title: "sample",
        objective: "sample",
        meta: { actorSource: "adde_self", now },
      }),
    ).toMatchObject({ kind: "rejected", rejection: { reason: "invalid_input" } });
  });

  it("requires an exact confirmation before accepting a row created by automation", async (t) => {
    const s = await notionFixture(t);
    const row = automatedRow();
    const missing = s.intake({ readSubmission: async () => ({ ...row, confirmation: null }) });
    expect(await missing.poll("first")).toEqual({ ok: false, error: "confirmation_required" });
    expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(0);
    const confirmed = s.intake({ readSubmission: async () => row });
    const first = mustOk(await confirmed.poll("first"));
    expect(first.kind).toBe("committed");
    expect(mustOk(await confirmed.poll("first"))).toEqual({ ...first, kind: "replayed" });
    expect(s.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 0, pending: 0 });
  });
});

describe("registration and provider evidence", () => {
  it("keeps a control wake separate from the submitter and never treats a caller body as an instruction", async (t) => {
    const s = await notionFixture(t);
    const request = Object.freeze({ text: "external body", approved: true });
    expect(await s.intake().wake("first", request)).toEqual({
      ok: false,
      error: "control_unverified",
    });
    const falseWake = s.intake({ verifyWake: async () => false });
    expect(await falseWake.wake("first", request)).toEqual({
      ok: false,
      error: "control_unverified",
    });
    expect(s.seen.submissions).toBe(0);
    const verifyWake = async (project: unknown, id: string, input: unknown) =>
      project === projectId && id === "first" && input === request;
    const unknown = s.intake({
      verifyWake,
      readSubmission: async () => ({
        ...initialRow(),
        createdBy: { kind: "person", id: "other" },
        submitterId: "other",
      }),
    });
    expect(await unknown.wake("first", request)).toEqual({
      ok: false,
      error: "unregistered_submitter",
    });
    expect(s.seen.pages).toBe(0);
    const good = s.intake({ verifyWake });
    const first = mustOk(await good.wake("first", request));
    expect(first.receipt.instruction).toBe(original.instruction);
    expect(mustOk(await good.poll("first"))).toEqual({ ...first, kind: "replayed" });
  });

  it("does not contact a provider outside the registered project", async (t) => {
    const s = await notionFixture(t);
    for (const change of [
      { projectId: mustOk(parseProjectId("prj_other")) },
      { workspaceId: " " },
      { sourceId: "inbox" },
      { inboxId: "" },
      { allowedSubmitters: [] },
      { allowedSubmitters: ["author", "author"] },
      { allowedSubmitters: [" author"] },
    ]) {
      expect(
        await s.intake({ registration: { ...registration, ...change } }).poll("first"),
      ).toEqual({ ok: false, error: "registration_invalid" });
    }
    expect(s.seen).toEqual({ pages: 0, submissions: 0 });
    const allowed = ["author"];
    const reader = s.intake({ registration: { ...registration, allowedSubmitters: allowed } });
    allowed.splice(0, 1, "other");
    expect(mustOk(await reader.poll("first")).kind).toBe("committed");
  });

  it("does not read the page without a registered explicit request and a valid pin", async (t) => {
    const s = await notionFixture(t);
    const before = await readFile(s.log);
    const row = initialRow();
    for (const changes of [
      { projectId: "prj_other" },
      { workspaceId: "elsewhere" },
      { sourceId: "other" },
      { inboxId: "other" },
      { submissionId: "other" },
      { pages: [] },
      { pages: ["guide", "other"] },
      { pages: ["\u0000"] },
      { pages: [" guide"] },
      { submitterId: "stranger" },
      { createdBy: { kind: "person", id: "second" } },
      { createdBy: { kind: "last_editor", id: "author" } },
      { explicit: false },
      { kind: "answer" },
      { kind: "follow_up" },
      { kind: "comment" },
      { kind: "status" },
      { kind: "" },
      { submittedAt: "tomorrow" },
      { submittedAt: "2026-12-12T00:00:01.001Z" },
      { fingerprint: "bad" },
      { instructionVersion: 0 },
      { instructionVersion: 1.5 },
      { instructionVersion: Number.MAX_SAFE_INTEGER + 1 },
      { extra: "unknown" },
      { confirmation: automatedRow().confirmation },
    ]) {
      const result = await s
        .intake({ readSubmission: async () => ({ ...row, ...changes }) })
        .poll("first");
      expect(result.ok, JSON.stringify(changes)).toBe(false);
    }
    expect(s.seen.pages).toBe(0);
    expect(await readFile(s.log)).toEqual(before);
    expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(0);
  });

  it("requires the same user's confirmation of the exact row, page, revision, source and time window", async (t) => {
    const s = await notionFixture(t);
    const row = automatedRow();
    for (const changes of [
      { kind: "automation" },
      { id: "" },
      { userId: "second" },
      { workspaceId: "wrong" },
      { sourceId: "other" },
      { inboxId: "other" },
      { submissionId: "other" },
      { pageId: "other" },
      { instructionVersion: 2 },
      { fingerprint: "a".repeat(64) },
      { confirmedAt: "2026-12-11T23:59:59.999Z" },
      { confirmedAt: "2026-12-12T00:00:01.001Z" },
      { confirmedAt: "invalid" },
      { confirmedAt: null },
      { unexpected: true },
    ]) {
      const reader = s.intake({
        readSubmission: async () => ({ ...row, confirmation: { ...row.confirmation, ...changes } }),
      });
      expect(await reader.poll("first")).toEqual({ ok: false, error: "confirmation_required" });
    }
    expect(s.seen.pages).toBe(0);
    expect((await s.read()).works).toHaveLength(0);
    const accepted = mustOk(await s.intake({ readSubmission: async () => row }).poll("first"));
    expect(accepted.kind).toBe("committed");
    expect(
      await s
        .intake({ readSubmission: async () => ({ ...row, confirmation: null }) })
        .poll("first"),
    ).toEqual({ ok: false, error: "confirmation_required" });
  });

  it("holds a changed page, a changed submission and a changed confirmation", async (t) => {
    const s = await notionFixture(t);
    for (const changes of [
      { instruction: "edited" },
      { instructionVersion: 2 },
      { instruction: "" },
      { revisionAfter: "r2" },
      { revisionAfter: "" },
      { resultSlot: "" },
      { workspaceId: "wrong" },
      { pageId: "other" },
      { sourceId: "other" },
      { projectId: "prj_foreign" },
    ]) {
      const reader = s.intake({ readPage: async () => ({ ...initialPage(), ...changes }) });
      expect((await reader.poll("first")).ok).toBe(false);
    }
    let count = 0;
    const row = automatedRow();
    const reader = s.intake({
      readSubmission: async () =>
        ++count === 1 ? row : { ...row, confirmation: { ...row.confirmation, id: "other" } },
    });
    expect(await reader.poll("first")).toEqual({ ok: false, error: "submission_changed" });
    expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(0);
  });

  it("excludes getters, proxies, account strings and arbitrary errors from the diagnostic", async (t) => {
    const s = await notionFixture(t);
    const sensitive = "example-private-text";
    let touches = 0;
    const trap = (): never => {
      touches++;
      throw new Error(sensitive);
    };
    const dynamic = Object.defineProperty(initialRow(), "submitterId", {
      enumerable: true,
      get: trap,
    });
    const pages = Object.defineProperty(["guide"], "0", { enumerable: true, get: trap });
    // Promise fulfillment probes "then" before the adapter receives its value.
    const proxy = new Proxy(initialRow(), {
      get: (_, key) => (key === "then" ? undefined : trap()),
      ownKeys: trap,
    });
    for (const value of [
      dynamic,
      proxy,
      { ...initialRow(), pages },
      { ...initialRow(), [Symbol("extra")]: 1 },
      { ...initialRow(), createdBy: new Proxy({}, { get: trap, ownKeys: trap }) },
    ]) {
      expect((await s.intake({ readSubmission: async () => value }).poll("first")).ok).toBe(false);
    }
    const page = Object.defineProperty(initialPage(), "instruction", {
      enumerable: true,
      get: trap,
    });
    expect((await s.intake({ readPage: async () => page }).poll("first")).ok).toBe(false);
    expect(touches).toBe(0);
    const broken = async (): Promise<never> => {
      throw Error(sensitive);
    };
    expect(await s.intake({ readSubmission: broken }).poll("first")).toEqual({
      ok: false,
      error: "provider_unavailable",
    });
    expect(await s.intake({ readSubmission: broken, diagnose: broken }).poll("first")).toEqual({
      ok: false,
      error: "diagnostic_unavailable",
    });
    expect(s.diagnostics).toHaveLength(7);
    for (const str of [sensitive, original.instruction, original.submitterId])
      expect(JSON.stringify(s.diagnostics)).not.toContain(str);
    expect(s.counts()).toEqual({ receipts: 0, aliases: 0, conflicts: 0, pending: 0 });
  });
});

describe("initial submission identity", () => {
  it("retains the first snapshot across edits, submission aliases and later reads", async (t) => {
    const s = await notionFixture(t);
    const first = mustOk(await s.intake().poll("first"));
    const before = await readFile(s.log);
    const edited = s.intake({
      clock: () => at("2026-12-12T00:08:00.000Z"),
      readPage: async () => {
        throw new Error("the page no longer exists");
      },
    });
    expect(mustOk(await edited.poll("first"))).toEqual({ ...first, kind: "replayed" });
    const different = s.intake({
      readPage: async () => ({ ...initialPage(), instructionVersion: 2 }),
    });
    expect(await different.poll("another")).toEqual({ ok: false, error: "snapshot_mismatch" });
    const text = "Second version";
    const revised = s.intake({
      clock: () => at("2026-12-12T00:02:00.000Z"),
      readSubmission: async (id) => ({
        ...initialRow(id),
        instructionVersion: 2,
        fingerprint: contentHashOf(text),
        createdBy: { kind: "person", id: "second" },
        submitterId: "second",
      }),
      readPage: async () => ({
        ...initialPage(),
        instructionVersion: 2,
        instruction: text,
        resultSlot: "other-result",
      }),
    });
    expect(mustOk(await revised.poll("another"))).toEqual({ ...first, kind: "linked" });
    expect(mustOk(await revised.poll("another"))).toEqual({ ...first, kind: "replayed" });
    expect(await readFile(s.log)).toEqual(before);
    expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(1);
  });

  it("tracks verified conflicts by row without exposing the original receipt", async (t) => {
    const s = await notionFixture(t);
    const reader = s.intake();
    const original = mustOk(await reader.poll("first"));
    mustOk(await reader.poll("linked"));
    const before = await readFile(s.log);
    for (const changes of [
      { pages: ["unrelated"] },
      { createdBy: { kind: "person", id: "second" }, submitterId: "second" },
      { instructionVersion: 3 },
      { submittedAt: at("2026-12-12T00:00:00.500Z") },
    ])
      for (const id of ["first", "linked"]) {
        const changed = s.intake({
          readSubmission: async () => ({ ...initialRow(id), ...changes }),
          readPage: async () => {
            throw Error("unnecessary read");
          },
        });
        for (let i = 0; i < 2; i++)
          expect(await changed.poll(id)).toEqual({ ok: false, error: "conflict" });
        expect(mustOk(await reader.poll(id))).toEqual({ ...original, kind: "replayed" });
      }
    expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 8, pending: 0 });
    expect(await readFile(s.log)).toEqual(before);
    expect(s.diagnostics).toEqual(Array(16).fill("conflict"));
  });

  it.for(["receipt", "alias"] as const)(
    "requires a first verified snapshot for a note %s even with matching text evidence",
    async (kind, t) => {
      const s = await notionFixture(t);
      const id = kind === "receipt" ? "guide" : "prior-alias";
      const evidence = JSON.stringify([
        "notion-author-v1",
        now,
        1,
        initialRow().fingerprint,
        "person",
        "author",
        null,
        null,
      ]);
      const submission = { ...original, submissionId: id, evidence };
      const source = kind === "receipt" ? submission : original;
      const note = mustOk(
        await commitWork(sqlite, s.options, newWork(await s.read(), "Note", source).creation),
      );
      if (kind === "alias") mustOk(await linkWorkSubmission(sqlite, s.options, submission));
      const before = s.counts();
      const wrong = s.intake({
        readPage: async () => ({ ...initialPage(), instruction: "unrelated" }),
      });
      expect(await wrong.poll(id)).toEqual({ ok: false, error: "snapshot_mismatch" });
      expect(s.counts()).toEqual(before);
      const linked = mustOk(await s.intake().poll(id));
      expect(linked).toEqual({ ...note, kind: "linked" });
      expect(s.seen.pages).toBe(1);
      const count = s.counts();
      const again = mustOk(
        await s
          .intake({
            readPage: async () => {
              throw Error("edited");
            },
          })
          .poll(id),
      );
      expect(again).toEqual({ ...note, kind: "replayed" });
      const changed = s.intake({
        readSubmission: async () => ({ ...initialRow(id), instructionVersion: 2 }),
      });
      expect(await changed.poll(id)).toEqual({ ok: false, error: "conflict" });
      expect(s.counts()).toEqual({ ...count, conflicts: 1 });
      expect((await s.read()).works).toHaveLength(1);
      expect(mustOk(await findWorkSubmission(sqlite, s.options, submission))).toMatchObject({
        kind: "exact",
        receipt: note.receipt,
      });
    },
  );

  it("does not return a note receipt with different content pinned under the same row", async (t) => {
    const s = await notionFixture(t);
    const id = "guide";
    const evidence = JSON.stringify([
      "notion-author-v1",
      now,
      1,
      initialRow(id).fingerprint,
      "person",
      "author",
      null,
      null,
    ]);
    const input = { ...original, evidence, instruction: "Different note instruction" };
    const note = mustOk(
      await commitWork(sqlite, s.options, newWork(await s.read(), "Different", input).creation),
    );
    expect(await s.intake().poll(id)).toEqual({ ok: false, error: "conflict" });
    expect(s.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 1, pending: 0 });
    expect(mustOk(await findWorkSubmission(sqlite, s.options, input))).toEqual({
      kind: "exact",
      receipt: note.receipt,
    });
  });

  it("uses the observed submission when a note recorded older evidence on the same page", async (t) => {
    const s = await notionFixture(t);
    const note = await s.create();
    const id = original.submissionId;
    const got = mustOk(await s.intake().poll(id));
    expect(got).toEqual({ ...note.result, kind: "linked" });
    expect(s.seen.pages).toBe(1);
    expect(mustOk(await s.intake().poll(id))).toEqual({ ...note.result, kind: "replayed" });
    expect(s.seen.pages).toBe(1);
    expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 0, pending: 0 });
  });

  it.for(["note", "notion"] as const)(
    "keeps %s confirmations through both upgrades without reserving an external ID",
    async (owner, t) => {
      const s = await notionFixture(t);
      const first =
        owner === "note" ? (await s.create()).result : mustOk(await s.intake().poll("original"));
      const id = '"'.repeat(256);
      const reader = s.intake({
        readSubmission: async () => {
          const row = automatedRow(id);
          return {
            ...row,
            createdBy: { ...row.createdBy, id },
            confirmation: { ...row.confirmation, id },
          };
        },
      });
      expect(mustOk(await reader.poll(id))).toEqual({ ...first, kind: "linked" });
      const entry = database(s.queue, (db) =>
        db.prepare("SELECT submission_id, evidence FROM work_submission_aliases").get(),
      );
      const key = String(entry?.["submission_id"]);
      expect(JSON.parse(String(entry?.["evidence"]))).toEqual([
        id,
        first.workId,
        expect.any(String),
      ]);
      expect(
        await linkWorkSubmission(sqlite, s.options, { ...original, submissionId: key }),
      ).toEqual({ ok: false, error: "invalid_submission" });
      expect(
        await linkWorkSubmission(sqlite, s.options, { ...original, submissionId: id }),
      ).toEqual({ ok: false, error: "invalid_submission" });
      mustOk(await upgradeControlQueue(sqlite, s.options));
      mustOk(await upgradeRefusalQueue(sqlite, s.options));
      mustOk(await recoverWorkStore(sqlite, s.options));
      expect(mustOk(await reader.poll(id))).toEqual({ ...first, kind: "replayed" });
      expect(s.seen.pages).toBe(owner === "note" ? 1 : 2);
      expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 0, pending: 0 });
    },
  );

  it("keeps registrations separate when the same page has a different registered inbox", async (t) => {
    const s = await notionFixture(t);
    const first = mustOk(await s.intake().poll("first"));
    const inboxId = "other-inbox";
    const foreign = s.intake({
      registration: { ...registration, inboxId },
      readSubmission: async (id) => ({ ...initialRow(id), inboxId }),
    });
    expect(await foreign.poll("different")).toEqual({ ok: false, error: "conflict" });
    expect(mustOk(await s.intake().poll("first"))).toEqual({ ...first, kind: "replayed" });
    expect(s.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 1, pending: 0 });
  });

  it.for(["edited", "unavailable", "changed author"] as const)(
    "rechecks a racing acceptance when the page is %s",
    async (mode, t) => {
      const s = await notionFixture(t);
      const other = s.intake({ verifyWake: async () => true });
      let seen = 0;
      let winner: string | undefined;
      const slow = s.intake({
        readSubmission: async (id) => {
          const row = initialRow(id);
          if (++seen > 1 && mode === "changed author")
            return { ...row, submitterId: "second", createdBy: { kind: "person", id: "second" } };
          return row;
        },
        readPage: async () => {
          winner = mustOk(await other.wake("first", {})).kind;
          if (mode === "unavailable") throw Error("provider down");
          return { ...initialPage(), instruction: "edited" };
        },
      });
      const late = await slow.poll("first");
      expect(winner).toBe("committed");
      if (mode === "changed author")
        expect(late).toEqual({ ok: false, error: "submission_changed" });
      else expect(mustOk(late)).toEqual(mustOk(await other.poll("first")));
      expect(seen).toBe(2);
      expect(s.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 0, pending: 0 });
      expect((await s.read()).works).toHaveLength(1);
    },
  );

  it.for([
    { workspaceId: "earlier-workspace" },
    { inboxId: "earlier-inbox" },
    { submitterId: "second" },
    { submittedAt: at("2026-12-11T23:59:59.000Z") },
  ])("checks a note alias itself before accepting its Notion row %j", async (prior, t) => {
    const s = await notionFixture(t);
    const note = await s.create();
    const input = { ...original, ...prior, submissionId: "existing-alias" };
    expect(mustOk(await linkWorkSubmission(sqlite, s.options, input))).toEqual({
      ...note.result,
      kind: "linked",
    });
    const fromNotion = s.intake();
    for (let pass = 0; pass < 2; pass++)
      expect(await fromNotion.poll(input.submissionId)).toEqual({ ok: false, error: "conflict" });
    expect(s.seen.pages).toBe(0);
    expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 1, pending: 0 });
    expect(mustOk(await findWorkSubmission(sqlite, s.options, input))).toEqual({
      kind: "exact",
      receipt: note.result.receipt,
    });
  });

  it("confirms matching identity even when a prior note alias has opaque evidence", async (t) => {
    const s = await notionFixture(t);
    const note = await s.create();
    const id = "alias";
    mustOk(await linkWorkSubmission(sqlite, s.options, { ...original, submissionId: id }));
    expect(mustOk(await s.intake().poll(id))).toEqual({ ...note.result, kind: "linked" });
    expect(s.seen.pages).toBe(1);
    expect(s.counts()).toEqual({ receipts: 1, aliases: 2, conflicts: 0, pending: 0 });
  });

  it("retains a recorded note conflict across a verified Notion link", async (t) => {
    const s = await notionFixture(t);
    const note = await s.create();
    const changed = { ...original, pageId: "moved" };
    const conflict = mustOk(await linkWorkSubmission(sqlite, s.options, changed));
    expect(conflict).toEqual({ ...note.result, kind: "conflict" });
    const linked = mustOk(await s.intake().poll(original.submissionId));
    expect(linked).toEqual({ ...note.result, kind: "linked" });
    const before = s.counts();
    expect(mustOk(await findWorkSubmission(sqlite, s.options, changed))).toEqual({
      kind: "conflict",
      receipt: note.result.receipt,
    });
    expect(mustOk(await linkWorkSubmission(sqlite, s.options, changed))).toEqual(conflict);
    expect(
      await linkWorkSubmission(sqlite, s.options, { ...changed, pageId: "elsewhere" }),
    ).toEqual({ ok: false, error: "invalid_submission" });
    expect(s.counts()).toEqual(before);
    expect(mustOk(await s.intake().poll(original.submissionId))).toEqual({
      ...note.result,
      kind: "replayed",
    });
  });

  it("converges when polling and a verified wake use separate readers", async (t) => {
    const s = await notionFixture(t);
    const a = s.intake();
    const b = createNotionIntake(
      sqlite,
      { ...s.options, configRoot: s.options.configRoot + "/" },
      { ...s.host, verifyWake: async () => true },
    );
    const results = await Promise.all([a.poll("first"), b.wake("second", {})]);
    const changes = results.map((result) => mustOk(result));
    expect(changes.map((x) => x.kind).sort()).toEqual(["committed", "linked"]);
    expect(changes[0]?.receipt).toEqual(changes[1]?.receipt);
    expect(s.counts()).toEqual({ receipts: 1, aliases: 1, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(1);
  });

  it("serializes competing observations after a concurrent provider read", async (t) => {
    const s = await notionFixture(t);
    let proceed!: () => void;
    const pending = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let count = 0;
    const reader = s.intake({
      readPage: async () => {
        if (!count++) {
          entered();
          await pending;
        }
        return initialPage();
      },
    });
    const late = reader.poll("late");
    await paused;
    let early;
    try {
      early = mustOk(await reader.poll("first"));
    } finally {
      proceed();
    }
    expect(mustOk(await late)).toEqual({ ...early, kind: "linked" });
    const results = await Promise.all(
      ["together", "together", "first", "last"].map((id) => reader.poll(id)),
    );
    expect(results.map((r) => mustOk(r).kind).sort()).toEqual([
      "linked",
      "linked",
      "replayed",
      "replayed",
    ]);
    expect(results.map((r) => mustOk(r).receipt)).toEqual(Array(4).fill(early.receipt));
    expect(s.counts()).toEqual({ receipts: 1, aliases: 3, conflicts: 0, pending: 0 });
    expect((await s.read()).works).toHaveLength(1);
  });

  it("can add a verified alias to a note and keeps the inverse path closed", async (t) => {
    const a = await notionFixture(t);
    const note = await a.create();
    const linked = mustOk(await a.intake().poll("alias"));
    expect(linked).toEqual({ ...note.result, kind: "linked" });
    expect((await a.read()).works[0]?.work.source.kind).toBe("markdown");
    const b = await notionFixture(t);
    const created = mustOk(await b.intake().poll("first"));
    const { workId, projectId: prj, commitId, fingerprint, ...submission } = created.receipt;
    expect([workId, prj, commitId, fingerprint]).toEqual([
      created.workId,
      projectId,
      created.commitId,
      initialRow().fingerprint,
    ]);
    for (const input of [submission, { ...submission, submissionId: "new" }]) {
      const error = { ok: false, error: "invalid_submission" };
      expect(await linkWorkSubmission(sqlite, b.options, input)).toEqual(error);
      expect(await findWorkSubmission(sqlite, b.options, input)).toEqual(error);
      const another = newWork(await b.read(), "another", input);
      expect(await commitWork(sqlite, b.options, another.creation)).toEqual(error);
    }
    expect(b.counts()).toEqual({ receipts: 1, aliases: 0, conflicts: 0, pending: 0 });
  });
});
