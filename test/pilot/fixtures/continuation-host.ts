import type { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import {
  trialFilesDigest,
  type CompletedTrialConversation,
  type ContinuationPlace,
  type ContinuationInput,
  type ContinuationReport,
  type TrialContinuationHost,
} from "../../../src/pilot/notion-orca/trial-continuation.js";

type LocalState = {
  place: ContinuationPlace;
  workspace: string;
  route: "idle" | "restored" | "busy" | "started_fresh" | "reopened" | "missing-thread";
};

/** A separate, synthetic provider that owns both the thread head and admission of every input.
 * The controller cannot write these tables; a location query receives no directive body. */
export function continuationProvider(
  db: DatabaseSync,
  original: CompletedTrialConversation,
  workspace: string,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_session(id INTEGER PRIMARY KEY,state TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS provider_input(submission TEXT PRIMARY KEY,thread TEXT NOT NULL,parent TEXT NOT NULL,input TEXT NOT NULL,report TEXT,UNIQUE(thread,parent)) STRICT`);
  const initial: LocalState = {
    workspace,
    route: "idle",
    place: {
      route: "idle",
      threadId: original.threadId,
      hostId: original.hostId,
      headTurnId: original.result.turnId,
      terminal: original.terminal,
      incarnationId: original.incarnationId,
      originReceipt: original.receipt,
      originAttempt: original.attempt,
      result: original.result,
      environment: original.environment,
      lease: "first-lease",
    },
  };
  db.prepare("INSERT OR IGNORE INTO provider_session VALUES(1,?)").run(JSON.stringify(initial));
  const state = (): LocalState =>
    JSON.parse(String(db.prepare("SELECT state FROM provider_session").get()?.state));
  const set = (next: LocalState) =>
    db.prepare("UPDATE provider_session SET state=? WHERE id=1").run(JSON.stringify(next));
  function locate(): Awaited<ReturnType<TrialContinuationHost["locate"]>> {
    const s = state();
    if (s.route === "missing-thread") return { route: "unavailable", missing: "thread" };
    if (s.route !== "idle" && s.route !== "restored") return { route: s.route };
    try {
      const dir = lstatSync(s.workspace);
      if (
        !dir.isDirectory() ||
        realpathSync(s.workspace) !== s.workspace ||
        (dir.mode & 0o777) !== 0o500 ||
        dir.uid !== process.getuid?.()
      )
        return { route: "unavailable", missing: "workspace" };
      if (!same(readdirSync(s.workspace).sort(), ["help.txt", "안내서.md"]))
        return { route: "unavailable", missing: "workspace" };
      for (const name of ["안내서.md", "help.txt"]) {
        const file = lstatSync(join(s.workspace, name));
        if (
          !file.isFile() ||
          file.nlink !== 1 ||
          (file.mode & 0o777) !== 0o400 ||
          file.uid !== dir.uid
        )
          return { route: "unavailable", missing: "workspace" };
      }
      const filesDigest = trialFilesDigest({
        guide: readFileSync(join(s.workspace, "안내서.md")),
        help: readFileSync(join(s.workspace, "help.txt")),
      });
      return { ...s.place, route: s.route, environment: { ...s.place.environment, filesDigest } };
    } catch {
      return { route: "unavailable", missing: "workspace" };
    }
  }
  const get = (id: string) => db.prepare("SELECT * FROM provider_input WHERE submission=?").get(id);
  let bodyReads = 0;
  const host: TrialContinuationHost = {
    async locate() {
      return locate();
    },
    async acceptIfCurrent(ticket, body) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = get(ticket.submissionId);
        if (existing)
          return same(JSON.parse(String(existing.input)).ticket, ticket) ? "accepted" : "refused";
        if (!same(locate(), ticket.place)) return "refused";
        const input: ContinuationInput = {
          ticket,
          role: "user",
          parentTurnId: ticket.place.headTurnId,
          turnId: "synthetic-turn-" + ticket.submissionId,
          text: body(),
        };
        bodyReads++;
        db.prepare("INSERT INTO provider_input VALUES(?,?,?,?,NULL)").run(
          ticket.submissionId,
          ticket.place.threadId,
          input.parentTurnId,
          JSON.stringify(input),
        );
        const s = state();
        s.place.headTurnId = input.turnId;
        s.route = "busy";
        s.place.lease = "after-" + ticket.submissionId;
        set(s);
        db.exec("COMMIT");
        return "accepted";
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    },
    async input(id) {
      const value = get(id)?.input;
      return value ? JSON.parse(String(value)) : undefined;
    },
    async unconsumedAt(ticket) {
      return !get(ticket.submissionId) && same(locate(), ticket.place)
        ? structuredClone(ticket)
        : undefined;
    },
    async report(input) {
      const value = get(input.ticket.submissionId)?.report;
      return value ? JSON.parse(String(value)) : undefined;
    },
  };
  return {
    host,
    state,
    set,
    bodyReads: () => bodyReads,
    complete(id: string, text: string) {
      const input: ContinuationInput = JSON.parse(String(get(id)?.input));
      const report: ContinuationReport = {
        role: "assistant",
        completed: true,
        threadId: input.ticket.place.threadId,
        turnId: input.turnId,
        submissionId: id,
        text,
      };
      db.prepare("UPDATE provider_input SET report=? WHERE submission=? AND report IS NULL").run(
        JSON.stringify(report),
        id,
      );
      const s = state();
      s.route = "idle";
      set(s);
    },
  };
}
