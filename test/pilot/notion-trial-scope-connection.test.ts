import { EventEmitter, once } from "node:events";
import * as sqlite from "node:sqlite";
import { duplexPair } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { openWorkflowDatabase } from "../../src/workflow/sqlite.js";
import { compareExample } from "../../src/pilot/notion-orca/comparison.js";
import { scopeChannelPeers } from "../../src/pilot/notion-orca/trial-scope-channel.js";
import {
  advanceScopeAnswer,
  inspectScope,
  scopeConnectionStore,
  storedScopeReport,
  type TrialScopeConnection,
} from "../../src/pilot/notion-orca/trial-scope-controller.js";
import type {
  ScopeCallIdentity,
  ScopeReply,
} from "../../src/pilot/notion-orca/trial-scope-mcp.mjs";
import { config, fixture, target } from "./fixtures/phone-answer.js";

const secret = "synthetic-handshake";
const worker = target.question.worker;
const identity: ScopeCallIdentity = {
  threadId: worker.threadId,
  turnId: worker.turnId,
  callId: "scope-call",
  sessionId: "provider-session",
};
const workspace = { id: "fixture", guide: "`demo show`", help: "demo list  목록" };
function attach(peers: ReturnType<typeof scopeChannelPeers>, id = identity, credential = secret) {
  const [server, client] = duplexPair();
  const frames: string[] = [];
  server.resume();
  client.on("data", (chunk) => frames.push(String(chunk)));
  onTestFinished(() => {
    server.destroy();
    client.destroy();
  });
  peers.authenticate(server, {
    secret: credential,
    identity: { ...id, connectionId: "from-wire" },
    connectionId: "from-wire",
  });
  return { server, client, frames };
}
async function disconnect({ server }: ReturnType<typeof attach>) {
  const closed = once(server, "close");
  server.destroy();
  await closed;
}
function setup() {
  const db = openWorkflowDatabase(sqlite, ":memory:"),
    phone = fixture(),
    peers = scopeChannelPeers(secret);
  onTestFinished(() => db.close());
  const read = vi.fn<TrialScopeConnection["read"]>().mockResolvedValue({ state: "open", worker });
  const connection = { channel: async () => peers, read };
  const inspect = async (channel = peers) => {
    const observed = await inspectScope(
      db,
      { ...connection, channel: async () => channel },
      worker.binding,
      worker.receipt,
    );
    expect(observed).toBeDefined();
    return observed!;
  };
  const answer = (original: Awaited<ReturnType<typeof inspect>>, http = phone.http) =>
    advanceScopeAnswer(db, config, target, workspace, original, http);
  const row = () => db.prepare("SELECT copy,issued,answered,result FROM pilot_open_scope").get()!;
  const pinned = () =>
    db
      .prepare("SELECT identity FROM notion_trial_scope WHERE key=?")
      .get(target.attempt.dispatchKey)!.identity;
  const marker = () =>
    db
      .prepare("SELECT connection_id FROM notion_trial_scope_peer WHERE key=?")
      .get(target.attempt.dispatchKey)?.connection_id;
  return { db, phone, peers, read, inspect, answer, row, pinned, marker };
}

it("authenticates each live stream with a controller-owned observation and keeps the worker wire unchanged", async () => {
  const f = setup();
  const invalid = attach(f.peers, identity, "wrong");
  expect(invalid.server.destroyed).toBe(true);
  expect(f.peers.observe()).toBeUndefined();
  const first = attach(f.peers),
    before = f.peers.observe()!;
  expect(before.identity).toEqual(identity);
  expect(Object.keys(before).sort()).toEqual(["connectionId", "firstConnectionId", "identity"]);
  expect(before.firstConnectionId).toBe(before.connectionId);
  expect(before.connectionId).toMatch(/^[a-f0-9-]{36}$/);
  expect(f.peers.current()).toEqual(identity);
  const original = await f.inspect();
  expect(JSON.parse(String(f.pinned()))).toEqual(identity);
  expect(f.marker()).toBe(before.connectionId);
  expect(f.read).toHaveBeenCalledWith(worker.binding, worker.receipt, identity);
  const duplicate = await f.inspect();
  expect(original.originalConnectionId()).toBe(before.connectionId);
  expect(f.peers.observe()?.connectionId).toBe(before.connectionId);
  await Promise.all([f.answer(original), f.answer(duplicate)]);
  await vi.waitFor(() => expect(first.frames).toHaveLength(1));
  const copy = String(f.row().copy),
    sent = JSON.parse(first.frames[0]!);
  expect(sent).toEqual(JSON.parse(copy).input);
  expect(first.frames[0]).not.toContain(before.connectionId);
  expect(first.frames[0]).not.toContain(secret);
  expect(f.peers.current()).toBeUndefined();
  expect(f.peers.observe()).toBeUndefined();
  await f.answer(await f.inspect());
  expect(first.frames).toHaveLength(1);
  expect(f.row()).toMatchObject({ copy, issued: 1, answered: 0, result: null });
});

it("keeps the question's first connection across comment polls and a controller restart with the same four IDs", async () => {
  const f = setup(),
    original = attach(f.peers);
  const first = await f.inspect(),
    stored = f.pinned();
  const marker = f.peers.observe()!.connectionId;
  await disconnect(original);
  const replacement = attach(f.peers);
  expect(f.peers.current()).toEqual(identity);
  expect(f.peers.observe()!.connectionId).not.toBe(marker);
  expect(first.originalConnectionId()).toBeUndefined();
  expect((await f.inspect()).originalConnectionId()).toBeUndefined();
  await f.answer(await f.inspect());
  const copy = String(f.row().copy);
  const restarted = scopeChannelPeers(secret),
    next = attach(restarted);
  await f.answer(await f.inspect(restarted));
  expect(f.pinned()).toBe(stored);
  expect(f.row()).toMatchObject({ copy, issued: 0, answered: 0, result: null });
  expect(JSON.parse(copy).input.text).toBe("한국어 예시만");
  expect([original.frames, replacement.frames, next.frames]).toEqual([[], [], []]);
});

it("marks a closed read side unavailable before the transport emits close", async () => {
  const f = setup(),
    active = attach(f.peers),
    observed = await f.inspect();
  const ended = once(active.server, "end");
  active.client.end();
  await ended;
  expect(f.peers.observe()).toBeUndefined();
  expect(await observed.stillOpen()).toBe(false);
  await f.answer(observed);
  expect(f.row()).toMatchObject({ issued: 0, answered: 0, result: null });
  expect(typeof f.row().copy).toBe("string");
  expect(active.frames).toEqual([]);
});

it.each([true, false])(
  "holds while two peers share the IDs and delivers only if the original survives (%s)",
  async (originalSurvives) => {
    const f = setup(),
      first = attach(f.peers),
      original = await f.inspect(),
      second = attach(f.peers);
    expect(f.peers.observe()).toBeUndefined();
    expect(await original.stillOpen()).toBe(false);
    await f.answer(await f.inspect());
    const copy = String(f.row().copy);
    expect(f.row()).toMatchObject({ issued: 0, answered: 0 });
    const leaving = originalSurvives ? second : first;
    await disconnect(leaving);
    const later = await f.inspect();
    expect(later.originalConnectionId()).toBe(originalSurvives ? f.marker() : undefined);
    await f.answer(later);
    if (originalSurvives) await vi.waitFor(() => expect(first.frames).toHaveLength(1));
    else expect(first.frames).toHaveLength(0);
    expect(second.frames).toEqual([]);
    expect(f.row()).toMatchObject({ copy, issued: originalSurvives ? 1 : 0, answered: 0 });
  },
);

it("cannot use the replacement connection when it appears during the first native read", async () => {
  const f = setup(),
    old = attach(f.peers),
    first = f.peers.observe()!;
  let replacement: ReturnType<typeof attach> | undefined;
  f.read.mockImplementationOnce(async () => {
    await disconnect(old);
    replacement = attach(f.peers);
    return { state: "open", worker };
  });
  const initial = await f.inspect();
  expect(initial.originalConnectionId()).toBeUndefined();
  expect(f.marker()).toBe(first.connectionId);
  await f.answer(await f.inspect());
  expect(replacement?.frames).toEqual([]);
  expect(f.row()).toMatchObject({ issued: 0, answered: 0 });
});

it("rechecks the original connection after the last native lookup and atomically at the write", async () => {
  const f = setup(),
    old = attach(f.peers),
    oldPeer = f.peers.observe()!,
    original = await f.inspect();
  let replacement: ReturnType<typeof attach> | undefined;
  f.read.mockImplementationOnce(async () => {
    await disconnect(old);
    replacement = attach(f.peers);
    return { state: "open", worker };
  });
  await f.answer(original);
  const copy = String(f.row().copy);
  // An issued intent alone cannot confirm a provider response or authorize another send.
  expect(f.row()).toMatchObject({ issued: 1, answered: 0, result: null });
  f.peers.offer(oldPeer, JSON.parse(copy).input);
  await f.answer(await f.inspect());
  expect([old.frames, replacement?.frames]).toEqual([[], []]);
  expect(f.row()).toMatchObject({ copy, issued: 1, answered: 0 });
});

it("does not let a faster competing poll bind a reconnect during the original verification", async () => {
  const f = setup(),
    old = attach(f.peers),
    firstMarker = f.peers.observe()!.connectionId;
  const gate = new EventEmitter(),
    entered = once(gate, "entered"),
    release = once(gate, "release");
  f.read.mockImplementationOnce(async () => {
    gate.emit("entered");
    await release;
    return { state: "open", worker };
  });
  const pending = f.inspect();
  await entered;
  let next: ReturnType<typeof attach>;
  try {
    await disconnect(old);
    next = attach(f.peers);
    expect(
      await inspectScope(
        f.db,
        { channel: async () => f.peers, read: f.read },
        worker.binding,
        worker.receipt,
      ),
    ).toBeUndefined();
  } finally {
    gate.emit("release");
  }
  expect((await pending).originalConnectionId()).toBeUndefined();
  expect(f.marker()).toBe(firstMarker);
  await f.answer(await f.inspect());
  expect(next.frames).toEqual([]);
  expect(f.row()).toMatchObject({ issued: 0, answered: 0 });
});

it("holds a second authenticated socket even if the first one closed before the first question poll", async () => {
  const f = setup(),
    original = attach(f.peers),
    first = f.peers.observe()!;
  await disconnect(original);
  const next = attach(f.peers),
    replacement = f.peers.observe()!;
  expect(replacement.firstConnectionId).toBe(first.connectionId);
  expect(replacement.connectionId).not.toBe(first.connectionId);
  expect(
    await inspectScope(
      f.db,
      { channel: async () => f.peers, read: f.read },
      worker.binding,
      worker.receipt,
    ),
  ).toBeUndefined();
  expect(f.marker()).toBe(first.connectionId);
  f.peers.offer(replacement, {
    deliveryId: "00000000-0000-4000-8000-000000000060",
    version: 1,
    questionKey: target.question.key,
    text: "한국어 예시만",
  });
  expect(next.frames).toEqual([]);
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM notion_trial_scope").get()?.n).toBe(0);
});

it("persists the authenticated socket before any poll, including across a fresh foreground channel", async () => {
  const f = setup(),
    key = target.attempt.dispatchKey;
  const first = scopeChannelPeers(secret, scopeConnectionStore(f.db, key).remember);
  const old = attach(first),
    originalId = first.observe()!.connectionId;
  expect(f.marker()).toBe(originalId);
  await disconnect(old);
  const restarted = scopeChannelPeers(secret, scopeConnectionStore(f.db, key).remember);
  const next = attach(restarted);
  expect(restarted.observe()?.firstConnectionId).toBe(originalId);
  expect(restarted.observe()?.connectionId).not.toBe(originalId);
  expect(
    await inspectScope(
      f.db,
      { channel: async () => restarted, read: f.read },
      worker.binding,
      worker.receipt,
    ),
  ).toBeUndefined();
  expect(next.frames).toEqual([]);
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM notion_trial_scope").get()?.n).toBe(0);
});

it("keeps a legacy unanswered row and its verified answer without assigning a new socket marker", async () => {
  const f = setup(),
    candidate = attach(f.peers);
  f.db.exec(
    "CREATE TABLE notion_trial_scope (key TEXT PRIMARY KEY, identity TEXT NOT NULL) STRICT",
  );
  const historic = JSON.stringify(identity);
  f.db
    .prepare("INSERT INTO notion_trial_scope VALUES(?,?)")
    .run(target.attempt.dispatchKey, historic);
  const observation = await f.inspect();
  expect(observation.originalConnectionId()).toBeUndefined();
  await f.answer(observation);
  expect(f.pinned()).toBe(historic);
  expect(f.marker()).toBeUndefined();
  expect(typeof f.row().copy).toBe("string");
  expect(f.row()).toMatchObject({ issued: 0, answered: 0, result: null });
  expect(candidate.frames).toEqual([]);
});

it("recovers a legacy provider receipt and final publication evidence independently of the current socket", async () => {
  const f = setup(),
    first = attach(f.peers);
  await f.answer(await f.inspect());
  await vi.waitFor(() => expect(first.frames).toHaveLength(1));
  const input: ScopeReply = JSON.parse(first.frames[0]!);
  const historic = JSON.stringify(identity);
  f.db
    .prepare("UPDATE notion_trial_scope SET identity=? WHERE key=?")
    .run(historic, target.attempt.dispatchKey);
  f.db.exec("DROP TABLE notion_trial_scope_peer");
  const other = attach(f.peers, { ...identity, callId: "another-call" });
  f.read.mockResolvedValue({ state: "answered", worker, input, final: compareExample(workspace)! });
  const observation = await f.inspect();
  expect(observation.originalConnectionId()).toBeUndefined();
  expect(await f.answer(observation)).toEqual({ status: "answer-delivered" });
  expect(storedScopeReport(f.db, target, workspace)?.report.scopeCall?.input).toEqual(input);
  expect(f.row()).toMatchObject({ issued: 1, answered: 1 });
  expect(f.pinned()).toBe(historic);
  expect(other.frames).toEqual([]);
});
