import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, inject, it } from "vitest";
import { z } from "zod";
import { openRunCaseSync, type RunCase } from "../helpers/run-ownership.js";

const script = fileURLToPath(new URL("../fixtures/work-store-process.ts", import.meta.url));
const loader = import.meta.resolve("tsx");
const firstCommitId = "cmt_processInitialized";
const firstEventId = "evt_processInitialized";
const firstWorkTime = "2026-12-12T00:03:00.000Z";
const firstInstruction = "안내서 초안을 검토해 주세요.\n";
const fingerprint = createHash("sha256").update(firstInstruction).digest("hex");
const boundaries = ["partial-log", "projection-commit", "queue-commit"] as const;
type Boundary = (typeof boundaries)[number];

const interruption = z.object({
  pid: z.number(),
  boundary: z.enum(boundaries),
  eventId: z.string(),
  commitId: z.string(),
  workId: z.string(),
  initialEnd: z.number(),
  fullEnd: z.number(),
  initialSha256: z.string(),
  partialSha256: z.string(),
  fullSha256: z.string(),
});

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function runNode(owner: RunCase, cwd: string, step: Boundary | "restart") {
  const release = owner.reserve("node");
  return new Promise<{
    pid: number | undefined;
    exit: Exit | undefined;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    let exit: Exit | undefined;
    let output: { error: Error | null; stdout: string; stderr: string } | undefined;
    try {
      const child = execFile(
        process.execPath,
        ["--import", loader, script, step],
        {
          cwd,
          env: { TMPDIR: cwd, TSX_DISABLE_CACHE: "1" },
          timeout: 6_000,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
        },
        (error, stdout, stderr) => {
          output = { error, stdout, stderr };
        },
      );
      child.once("exit", (code, signal) => {
        exit = { code, signal };
      });
      child.once("close", () => {
        release();
        if (!output) {
          reject(new Error("Fixture Node closed without an execFile result"));
        } else if (!exit && output.error) {
          reject(output.error);
        } else {
          resolve({ pid: child.pid, exit, stdout: output.stdout, stderr: output.stderr });
        }
      });
    } catch (error) {
      release();
      reject(error);
    }
  });
}

describe.skipIf(process.platform !== "darwin")("work store recovery after process exit", () => {
  it.for(boundaries)("recovers on a fresh Node after %s", async (boundary, context) => {
    const owner = openRunCaseSync(inject("addeOwnedRun"));
    context.onTestFinished(() => {
      owner.removeAfterClose();
      expect(existsSync(owner.root)).toBe(false);
    });
    const root = await realpath(owner.root);
    const writer = await runNode(owner, root, boundary);
    expect(writer.exit, writer.stderr).toEqual({ code: 79, signal: null });
    const original = interruption.parse(JSON.parse(writer.stdout));
    expect(original).toMatchObject({ pid: writer.pid, boundary });

    const restart = await runNode(owner, root, "restart");
    expect(restart.exit, restart.stderr).toEqual({ code: 0, signal: null });
    expect(restart.pid).not.toBe(writer.pid);
    const evidence: unknown = JSON.parse(restart.stdout);

    const { eventId, commitId, workId } = original;
    const partial = boundary === "partial-log";
    const finalQueue = boundary === "queue-commit";
    const beforePosition = { position: 0, eventId: firstEventId, commitId: firstCommitId };
    const finalPosition = { position: 1, eventId, commitId };
    const initialLog = {
      end: original.initialEnd,
      sha256: original.initialSha256,
      partialLength: 0,
      commits: [firstCommitId],
    };
    const fullLog = {
      end: original.fullEnd,
      sha256: original.fullSha256,
      partialLength: 0,
      commits: [firstCommitId, commitId],
    };
    const initialQueue = { ...beforePosition, end: initialLog.end, sha256: initialLog.sha256 };
    const finalQueuePosition = { ...finalPosition, end: fullLog.end, sha256: fullLog.sha256 };
    const initialObservation = {
      eventId: firstEventId,
      type: "store_set_initialized",
      position: 0,
      occurredAt: "2026-12-12T00:00:00.000Z",
    };
    const createdObservation = {
      eventId,
      type: "work_created",
      position: 1,
      occurredAt: firstWorkTime,
    };
    const initialProjection = {
      position: [beforePosition],
      works: [],
      observations: [initialObservation],
    };
    const finalProjection = {
      position: [finalPosition],
      works: [{ workId, createdAt: firstWorkTime, sourceKind: "markdown" }],
      observations: [initialObservation, createdObservation],
    };
    const storedReceipt = {
      workId,
      commitId,
      fingerprint,
      submittedAt: "2026-12-12T00:01:00.000Z",
      receivedAt: "2026-12-12T00:02:00.000Z",
      instruction: firstInstruction,
    };
    const receipt = {
      ...storedReceipt,
      projectId: "prj_processRecovery",
      submissionId: "fixture-submission",
      instructionVersion: 1,
      resultSlot: "fixture-result-slot",
    };
    const final = {
      log: fullLog,
      queue: { position: [finalQueuePosition], intents: [], receipts: [storedReceipt] },
      projection: finalProjection,
    };

    expect(evidence).toMatchObject({
      pid: restart.pid,
      before: {
        log: partial
          ? {
              ...initialLog,
              end: initialLog.end + 23,
              sha256: original.partialSha256,
              partialLength: 23,
            }
          : fullLog,
        queue: {
          position: [finalQueue ? finalQueuePosition : initialQueue],
          intents: finalQueue ? [] : [{ eventId, commitId, createdAt: firstWorkTime }],
          receipts: finalQueue ? [storedReceipt] : [],
        },
        projection: partial ? initialProjection : finalProjection,
      },
      recovery: {
        kind: partial ? "discarded" : finalQueue ? "ready" : "completed",
        anchor: partial
          ? { lastCommitId: firstCommitId, end: initialLog.end, sha256: initialLog.sha256 }
          : { lastCommitId: commitId, end: fullLog.end, sha256: fullLog.sha256 },
        works: partial ? [] : [{ work: { id: workId, createdAt: firstWorkTime } }],
      },
      found: partial ? { kind: "new" } : { kind: "exact", receipt },
      recovered: partial
        ? {
            log: initialLog,
            queue: { position: [initialQueue], intents: [], receipts: [] },
            projection: initialProjection,
          }
        : final,
      firstRetry: { kind: partial ? "committed" : "replayed", workId, commitId, receipt },
      replay: { kind: "replayed", workId, commitId, receipt },
      after: final,
    });
    const { wal } = z
      .object({ wal: z.object({ queue: z.number(), projection: z.number() }) })
      .parse(evidence);
    expect(wal.queue).toBeGreaterThan(32);
    if (partial) expect(wal.projection).toBe(0);
    else expect(wal.projection).toBeGreaterThan(32);
  });
});
