/** Standalone Node stdio server. The profile permits reading only this entry and one rendezvous file. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { dirname, join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const scopeToolName = "ask_trial_scope";
export const scopeQuestion = "영문 예시도 검토할까요?";
export const scopeAnswer = "한국어 예시만";
export const scopeToolDefinition = {
  name: scopeToolName,
  description: scopeQuestion,
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
} as const;
export interface ScopeCallIdentity {
  callId: string;
  threadId: string;
  sessionId: string;
  turnId: string;
}
export interface ScopeReply {
  deliveryId: string;
  questionKey: string;
  version: 1;
  text: typeof scopeAnswer;
}
export const protocolVersion = "2025-11-25";
const supported = new Set([protocolVersion, "2025-06-18", "2025-03-26", "2024-11-05"]);
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const identifier = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_.:-]{1,200}$/u.test(v);
export function callIdentity(v: unknown): ScopeCallIdentity | undefined {
  if (
    !object(v) ||
    !identifier(v.callId) ||
    !identifier(v.sessionId) ||
    !identifier(v.threadId) ||
    !identifier(v.turnId)
  )
    return;
  return { callId: v.callId, threadId: v.threadId, sessionId: v.sessionId, turnId: v.turnId };
}
export function scopeReply(v: unknown): ScopeReply | undefined {
  if (
    !object(v) ||
    typeof v.deliveryId !== "string" ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v.deliveryId) ||
    typeof v.questionKey !== "string" ||
    !/^dsp_[a-f0-9]{32}\/scope$/.test(v.questionKey) ||
    v.version !== 1 ||
    v.text !== scopeAnswer
  )
    return;
  return { deliveryId: v.deliveryId, questionKey: v.questionKey, version: 1, text: scopeAnswer };
}
export async function serveScopeStdio(
  input: Readable,
  output: Writable,
  receive: (id: ScopeCallIdentity, signal: AbortSignal) => Promise<ScopeReply | undefined>,
) {
  let initialized = false,
    ready = false,
    used = false;
  let active: { id: string | number; abort: AbortController } | undefined;
  let pending: Promise<void> | undefined;
  const send = (id: unknown, body: object) => {
    if (!output.destroyed) output.write(JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n");
  };
  const error = (id: unknown, code: number) =>
    send(id, { error: { code, message: "Scope request unavailable." } });
  const handle = (line: string) => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      error(null, -32700);
      return;
    }
    if (!object(m) || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      error(null, -32600);
      return;
    }
    const p = object(m.params) ? m.params : {};
    if (m.id === undefined) {
      if (m.method === "notifications/initialized" && initialized) ready = true;
      if (m.method === "notifications/cancelled" && active && p.requestId === active.id)
        active.abort.abort();
      return;
    }
    const id = m.id;
    if (typeof id !== "string" && !Number.isSafeInteger(id)) {
      error(null, -32600);
      return;
    }
    if (typeof id !== "string" && typeof id !== "number") return;
    if (m.method === "initialize" && !initialized && typeof p.protocolVersion === "string") {
      initialized = true;
      send(id, {
        result: {
          protocolVersion: supported.has(p.protocolVersion) ? p.protocolVersion : protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "adde-scope", version: "1" },
        },
      });
      return;
    }
    if (m.method === "ping") {
      send(id, { result: {} });
      return;
    }
    if (!ready) {
      error(id, -32600);
      return;
    }
    if (m.method === "tools/list") {
      send(id, { result: { tools: [scopeToolDefinition] } });
      return;
    }
    if (m.method !== "tools/call") {
      error(id, -32601);
      return;
    }
    const meta = object(p._meta) ? p._meta : {},
      turn = meta["x-codex-turn-metadata"];
    const identity = callIdentity({
      callId: meta.callId,
      threadId: meta.threadId,
      sessionId: meta.sessionId,
      turnId: object(turn) ? turn.turn_id : undefined,
    });
    if (
      used ||
      !identity ||
      p.name !== scopeToolName ||
      (p.arguments !== undefined &&
        (!object(p.arguments) || Object.keys(p.arguments).length !== 0)) ||
      (object(turn) &&
        ((turn.thread_id != null && turn.thread_id !== meta.threadId) ||
          (turn.session_id != null && turn.session_id !== meta.sessionId) ||
          turn.forked_from_thread_id != null)) ||
      Object.keys(p).some((k) => !["name", "arguments", "_meta"].includes(k))
    ) {
      error(id, -32602);
      return;
    }
    used = true;
    const abort = new AbortController();
    active = { id, abort };
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(55 * 60_000)]);
    pending = (async () => {
      try {
        const answer = scopeReply(await receive(identity, signal));
        if (answer && !signal.aborted)
          send(id, {
            result: {
              content: [{ type: "text", text: answer.text }],
              _meta: {
                "adde/delivery": {
                  id: answer.deliveryId,
                  key: answer.questionKey,
                  version: answer.version,
                },
              },
            },
          });
        else if (!abort.signal.aborted) error(id, -32000);
      } catch {
        if (!abort.signal.aborted) error(id, -32000);
      } finally {
        active = undefined;
      }
    })();
  };
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start),
          part = bytes.subarray(start, end < 0 ? bytes.length : end);
        if (tail.length + part.length > 65536) {
          error(null, -32600);
          return;
        }
        tail = Buffer.concat([tail, part]);
        if (end < 0) break;
        handle(new TextDecoder("utf-8", { fatal: true }).decode(tail));
        tail = Buffer.alloc(0);
        start = end + 1;
      }
    }
  } finally {
    active?.abort.abort();
    await pending;
  }
}

/** Read a single bounded frame from a private Unix socket. */
export function socketLine(socket: Socket, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const finish = (ok: boolean, v?: unknown) => {
      socket.off("data", data);
      socket.off("error", stop);
      socket.off("close", stop);
      signal.removeEventListener("abort", stop);
      if (ok) resolve(v);
      else reject(Error("Scope connection closed."));
    };
    const stop = () => finish(false);
    const data = (chunk: Buffer) => {
      if (bytes.length + chunk.length > 4096) {
        stop();
        return;
      }
      bytes = Buffer.concat([bytes, chunk]);
      const end = bytes.indexOf(10);
      if (end < 0) return;
      if (end !== bytes.length - 1) {
        stop();
        return;
      }
      try {
        finish(true, JSON.parse(bytes.subarray(0, end).toString("utf8")));
      } catch {
        stop();
      }
    };
    socket.on("data", data);
    socket.once("error", stop);
    socket.once("close", stop);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}
export function localSocketPath(path: string) {
  const rel = relative(process.cwd(), path),
    shorter = Buffer.byteLength(rel) < Buffer.byteLength(path) ? rel : path;
  if (!shorter || Buffer.byteLength(shorter) > 103) throw Error("Scope socket path is too long.");
  return shorter;
}
export async function waitForScopeController(
  file: string,
  identity: ScopeCallIdentity,
  signal: AbortSignal,
): Promise<ScopeReply | undefined> {
  while (!signal.aborted) {
    let socket: Socket | undefined;
    try {
      const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let manifest;
      try {
        const st = await f.stat();
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          st.uid !== process.getuid?.() ||
          (st.mode & 0o7777) !== 0o600 ||
          st.size > 1024
        )
          throw Error();
        manifest = JSON.parse(await f.readFile("utf8"));
      } finally {
        await f.close();
      }
      if (
        !object(manifest) ||
        typeof manifest.socket !== "string" ||
        !/^s-[a-f0-9]{10}$/.test(manifest.socket) ||
        typeof manifest.secret !== "string" ||
        !/^[a-f0-9]{64}$/.test(manifest.secret)
      )
        return;
      socket = createConnection(localSocketPath(join(dirname(file), manifest.socket)));
      socket.on("error", () => {});
      const response = socketLine(socket, signal);
      socket.write(JSON.stringify({ secret: manifest.secret, identity }) + "\n");
      const reply = scopeReply(await response);
      if (reply) return reply;
    } catch {
      /* Foreground controller can be restarted while this same request remains open. */
    } finally {
      socket?.destroy();
    }
    try {
      await delay(250, undefined, { signal });
    } catch {
      return;
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !file ||
    !/^scope-[a-f0-9]{32}\.json$/.test(file.slice(file.lastIndexOf("/") + 1))
  )
    process.exitCode = 2;
  else
    try {
      await serveScopeStdio(process.stdin, process.stdout, (id, signal) =>
        waitForScopeController(file, id, signal),
      );
    } catch {
      process.exitCode = 1;
    }
}
