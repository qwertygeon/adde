import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual as same } from "node:util";
import {
  callIdentity,
  socketLine,
  localSocketPath,
  type ScopeCallIdentity,
  type ScopeReply,
} from "./trial-scope-mcp.mjs";
export interface ScopeProfile {
  dispatchKey: string;
  directory: string;
}
export function scopePaths({ dispatchKey, directory }: ScopeProfile) {
  if (
    !/^dsp_[a-f0-9]{32}$/.test(dispatchKey) ||
    !isAbsolute(directory) ||
    Array.from(directory).some(
      (char) => char.charCodeAt(0) < 32 || ["*", "?", "[", "]", "\\"].includes(char),
    )
  )
    throw Error("Invalid scope selection.");
  const tag = dispatchKey.slice(4);
  return {
    name: "adde_scope_" + tag.slice(0, 12),
    manifest: join(directory, "scope-" + tag + ".json"),
  };
}
export interface ScopePeerObservation {
  identity: ScopeCallIdentity;
  connectionId: string;
  firstConnectionId: string | null;
}
type RememberConnection = (identity: ScopeCallIdentity, marker: string) => string | undefined;

/** The controller assigns the marker after authenticating the transport. It never goes on the wire. */
export function scopeChannelPeers(secret: string, remember?: RememberConnection) {
  const peers = new Map<Duplex, ScopePeerObservation>();
  const firstConnections = new Map<string, string>();
  const original =
    remember ??
    ((identity, marker) => {
      const key = JSON.stringify(identity),
        first = firstConnections.get(key) ?? marker;
      firstConnections.set(key, first);
      return first;
    });
  function only() {
    if (peers.size !== 1) return;
    const entry = peers.entries().next().value;
    if (entry && !entry[0].destroyed && entry[0].readable && entry[0].writable) return entry;
  }
  return {
    authenticate(conn: Duplex, frame: unknown) {
      const msg = frame as { secret?: unknown; identity?: unknown } | null;
      const identity = callIdentity(msg?.identity);
      if (
        !identity ||
        msg?.secret !== secret ||
        conn.destroyed ||
        !conn.readable ||
        !conn.writable
      ) {
        conn.destroy();
        return;
      }
      if (peers.has(conn)) return;
      const connectionId = randomUUID();
      let firstConnectionId: string | null;
      try {
        firstConnectionId = original(identity, connectionId) ?? null;
      } catch {
        conn.destroy();
        return;
      }
      peers.set(conn, { identity, connectionId, firstConnectionId });
      const forget = () => {
        peers.delete(conn);
      };
      conn.once("end", forget);
      conn.once("error", forget);
      conn.once("close", forget);
    },
    current(): ScopeCallIdentity | undefined {
      return structuredClone(only()?.[1].identity);
    },
    observe(): ScopePeerObservation | undefined {
      return structuredClone(only()?.[1]);
    },
    offer(expected: ScopePeerObservation, answer: ScopeReply) {
      const entry = only();
      if (
        !entry ||
        entry[1].connectionId !== entry[1].firstConnectionId ||
        !same(entry[1], expected)
      )
        return;
      peers.delete(entry[0]);
      entry[0].end(JSON.stringify(answer) + "\n");
    },
  };
}
/** Only the controller owns the trial database and Notion connection. The MCP peer receives one answer on its original socket. */
export async function openScopeChannel(profile: ScopeProfile, remember?: RememberConnection) {
  const { directory } = profile,
    { manifest } = scopePaths(profile),
    st = await lstat(directory);
  if (
    (await realpath(directory)) !== directory ||
    !st.isDirectory() ||
    st.uid !== process.getuid?.() ||
    (st.mode & 0o7777) !== 0o700
  )
    throw Error("Invalid scope directory.");
  const secret = randomBytes(32).toString("hex"),
    socket = join(directory, "s-" + randomBytes(5).toString("hex"));
  const address = localSocketPath(socket);
  const { authenticate, current, observe, offer } = scopeChannelPeers(secret, remember);
  const connections = new Set<Socket>();
  const server = createServer((conn) => {
    conn.on("error", () => {});
    connections.add(conn);
    conn.once("close", () => {
      connections.delete(conn);
    });
    if (connections.size > 8) {
      conn.destroy();
      return;
    }
    void socketLine(conn, AbortSignal.timeout(2000)).then(
      (raw) => authenticate(conn, raw),
      () => conn.destroy(),
    );
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(address, () => {
      server.off("error", fail);
      ok();
    });
  });
  const close = async () => {
    for (const c of connections) c.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  const temp = socket + ".json";
  try {
    const f = await open(temp, "wx", 0o600);
    try {
      await f.writeFile(JSON.stringify({ socket: basename(socket), secret }));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(temp, manifest);
  } catch (e) {
    await close();
    await unlink(temp).catch(() => {});
    throw e;
  }
  return { current, observe, offer, close };
}
export type ScopeChannel = Awaited<ReturnType<typeof openScopeChannel>>;
