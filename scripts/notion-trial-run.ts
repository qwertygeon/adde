import { notionId } from "../src/pilot/notion-orca/read-response.js";
import { openWorkflowDatabase } from "../src/workflow/sqlite.js";
import {
  openScopeChannel,
  scopePaths,
  type ScopeChannel,
} from "../src/pilot/notion-orca/trial-scope-channel.js";
import { scopeConnectionStore } from "../src/pilot/notion-orca/trial-scope-controller.js";
import { scopeReportSchema, type AttemptBinding } from "../src/pilot/notion-orca/orca.js";
import {
  trialFilesDigest,
  type CompletedTrialConversation,
} from "../src/pilot/notion-orca/trial-continuation.js";
import { receiveTrialDirectives } from "../src/pilot/notion-orca/trial-directive.js";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  stat as fileStat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { defaultBase, projectPaths } from "../src/shared/paths.js";
import {
  checkStorePath,
  readPublishedTrialRecord,
  runNotionTrial,
  type NotionTrialRunOptions,
  type NotionTrialRunResult,
} from "../src/pilot/notion-orca/trial-run.js";
import { recoverNotionTrialPublication } from "../src/pilot/notion-orca/trial-publish.js";
import {
  startTrialDispatch,
  lookupTrialDispatch,
  readTrialDispatch,
  readTrialScopeCall,
  readTrialReservedAnswer,
  readTrialFollowUpReport,
} from "../src/pilot/notion-orca/trial-dispatch.js";
import {
  prepareTrialTerminal,
  closeTrialTerminal,
  requireEmptyTrialHost,
  TrialTerminalError,
} from "../src/pilot/notion-orca/trial-terminal.js";
import {
  verifyTrialRecoverySources,
  type TrialRecoveryOrigin,
} from "../src/pilot/notion-orca/trial-terminal-recovery.js";
import {
  readNotionTrialReadiness,
  type NotionTrialReadiness,
  type ReadyTrial,
} from "../src/pilot/notion-orca/trial-readiness.js";
import { readNotionProjectConfig } from "./notion-read.js";
import {
  parseTrialSelector,
  readTrialBinding,
  readTrialSelection,
  readinessReporter,
} from "./notion-trial-watch.js";

import {
  acquireTrialWorktree,
  lockTrialWorktree,
  readTrialRecoveryHost,
  readTrialWorktree,
  releaseTrialWorktree,
} from "../src/pilot/notion-orca/trial-worktree.js";

const project = "notion-orca-pilot";
const preCreateStages = new Set([
  "workspace",
  "codex-preflight",
  "terminal-preflight",
  "startup-terminal-check",
  "terminal-inventory",
  "terminal-create-reservation",
]);
const usage =
  "Usage: pnpm exec tsx scripts/notion-trial-run.ts --project notion-orca-pilot [--scope-tool [--trial phone-02]] [--additional-instructions | --check-before-dispatch | --recover-before-dispatch]";

function scopePollInterval(result: NotionTrialRunResult) {
  switch (result.status) {
    case "confirmation-pending":
      return 30_000;
    case "question-open":
    case "question-publication-pending":
    case "answer-read-incomplete":
      return 15_000;
    case "answer-delivered":
    case "answer-delivery-pending":
    case "report-pending":
      return 3000;
    case "publication-pending":
      if (result.reason === "lookup-incomplete" || result.reason === "empty-result") return 3000;
  }
}

function sameReadiness(original: ReadyTrial, current: NotionTrialReadiness): current is ReadyTrial {
  if (current.status !== "ready") return false;
  const expected =
    original.questionBlockId === undefined && current.questionBlockId
      ? { ...original, questionBlockId: current.questionBlockId }
      : original;
  return isDeepStrictEqual(current, expected);
}

async function localFile(path: string, max: number, mode?: number) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await f.stat();
    if (
      !st.isFile() ||
      st.nlink !== 1 ||
      st.uid !== process.getuid?.() ||
      st.size > max ||
      (mode !== undefined && (st.mode & 0o7777) !== mode)
    )
      throw Error("Invalid pilot file.");
    return await f.readFile("utf8");
  } finally {
    await f.close();
  }
}

async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function pinnedWorkspace(root: string, scoped: boolean) {
  const raw: unknown = JSON.parse(
    await localFile(
      join(root, scoped ? "pilot-scope-workspace.json" : "pilot-trial-workspace.json"),
      8192,
      0o600,
    ),
  );
  if (typeof raw !== "string" || !isAbsolute(raw) || resolve(raw) !== raw)
    throw Error("Invalid trial workspace.");
  return raw;
}
async function loadWorkspace(root: string, scoped: boolean) {
  const raw = await pinnedWorkspace(root, scoped);
  if ((await realpath(raw)) !== raw) throw Error("Invalid trial workspace.");
  const dir = await lstat(raw);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o7777) !== 0o500)
    throw Error("Expected a read-only dedicated folder.");
  if (!isDeepStrictEqual((await readdir(raw)).sort(), ["help.txt", "안내서.md"].sort()))
    throw Error("Unexpected trial inputs.");
  const [guide, help] = await Promise.all([
    localFile(join(raw, "안내서.md"), 65536, 0o400),
    localFile(join(raw, "help.txt"), 65536, 0o400),
  ]);
  const [expectedGuide, expectedHelp] = await Promise.all(
    ["안내서.md", "help.txt"].map((name) =>
      readFile(new URL("../examples/notion-orca/" + name, import.meta.url), "utf8"),
    ),
  );
  if (guide !== expectedGuide || help !== expectedHelp) throw Error("Unexpected example contents.");
  return { id: raw, guide, help };
}

export async function notionTrialRunCommand(
  argv: string[],
  write: (s: string) => void,
  wait: (ms: number) => Promise<void> = sleep,
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    write(usage);
    return 0;
  }
  const selection = parseTrialSelector(argv.slice(2));
  const flags = selection?.flags ?? [];
  const scoped = flags.includes("--scope-tool"),
    directives = flags.includes("--additional-instructions");
  const check = flags.includes("--check-before-dispatch");
  let recovering = flags.includes("--recover-before-dispatch");
  if (
    !selection ||
    argv[0] !== "--project" ||
    argv[1] !== project ||
    flags.length !== new Set(flags).size ||
    flags.filter((f) => f !== "--scope-tool").length > 1 ||
    flags.some(
      (f) =>
        ![
          "--scope-tool",
          "--additional-instructions",
          "--check-before-dispatch",
          "--recover-before-dispatch",
        ].includes(f),
    )
  ) {
    write(usage);
    return 2;
  }
  let channel: Promise<ScopeChannel> | undefined, channelKey: string | undefined;
  try {
    const base = await realpath(defaultBase()),
      projectRoot = projectPaths(base, project).root;
    const config = await readNotionProjectConfig(base, project);
    const { root, binding } = await readTrialSelection(
      projectRoot,
      new AbortController().signal,
      scoped,
      selection.separate,
    );
    if (scoped && !directives && !selection.separate) {
      try {
        const plain = await readTrialBinding(root, new AbortController().signal);
        if (
          notionId(plain.pageId) === notionId(binding.pageId) ||
          notionId(plain.submissionId) === notionId(binding.submissionId)
        )
          throw Error("Use a separate trial submission.");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    // The MCP socket shares this private directory and must fit the local Unix socket path limit.
    const dir = join(root, selection.separate ? "run" : scoped ? "live-scope-trial" : "live-trial");
    if (check || recovering) {
      if (!(await present(dir))) {
        write('{"status":"preflight-unavailable"}');
        return 1;
      }
    } else await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir);
    if (
      (await realpath(dir)) !== dir ||
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o700
    )
      throw Error("Invalid trial state directory.");
    const pausedFile = join(dir, "preflight-paused.json"),
      terminalFile = join(dir, "prepared-terminal.json");
    const storePath = join(dir, "trial.sqlite");
    const profileFile = join(dir, "scope-profile.json");
    const createFile = join(dir, "terminal-create-intent.json");
    const dispatchFile = join(dir, "orca-dispatch-intent.json");
    const closeIntent = join(dir, "startup-close-intent.json");
    const closeReceipt = join(dir, "startup-close-receipt.json");
    const profileFor = (attempt: AttemptBinding) => ({
      dispatchKey: attempt.dispatchKey,
      directory: dir,
    });
    async function channelFor(attempt: AttemptBinding) {
      if (channelKey !== undefined && channelKey !== attempt.dispatchKey)
        throw Error("Mismatched scope attempt.");
      channelKey = attempt.dispatchKey;
      channel ??= (async () => {
        const sqlite = await import("node:sqlite");
        if (!checkStorePath(storePath, false)) throw Error("Missing trial store.");
        const db = openWorkflowDatabase(sqlite, storePath);
        try {
          const { remember } = scopeConnectionStore(db, attempt.dispatchKey);
          const live = await openScopeChannel(profileFor(attempt), remember);
          return {
            ...live,
            async close() {
              try {
                await live.close();
              } finally {
                db.close();
              }
            },
          };
        } catch (e) {
          db.close();
          throw e;
        }
      })();
      return channel;
    }
    const completed = await readPublishedTrialRecord(storePath, config, binding);
    if (completed && (check || recovering)) {
      write('{"status":"preflight-unavailable"}');
      return 1;
    }
    if (completed?.publication.confirmedAnswer) {
      const current = await recoverNotionTrialPublication(config, completed.publication);
      if (
        current.status !== "published" ||
        current.resultBlockId !== completed.publication.resultBlockId
      ) {
        write(
          JSON.stringify({
            status: "publication-pending",
            reason: current.status === "publication-pending" ? current.reason : "lookup-incomplete",
          }),
        );
        return 1;
      }
    }
    if (directives) {
      if (!completed) {
        write('{"status":"original-result-required"}');
        return 1;
      }
      const p = completed.publication,
        report = p.acceptedReport;
      let origin: CompletedTrialConversation | undefined;
      const scopedReport = scopeReportSchema.safeParse(report);
      if (scopedReport.success) {
        const worker = scopedReport.data.scopeCall.worker;
        try {
          const proof = JSON.parse(await localFile(profileFile, 4096, 0o600));
          if (
            proof.key === p.attempt.dispatchKey &&
            proof.hostId === worker.hostId &&
            proof.handle === worker.terminal &&
            proof.incarnationId === worker.incarnationId &&
            typeof proof.providerAccount === "string" &&
            /^[a-f0-9]{64}$/.test(proof.providerAccount) &&
            typeof proof.effectivePermissions === "string" &&
            /^[a-f0-9]{64}$/.test(proof.effectivePermissions)
          )
            origin = {
              attempt: p.attempt,
              receipt: p.receipt,
              ownerId: binding.authorizedUserId,
              pageId: binding.pageId,
              requestId: binding.submissionId,
              result: {
                blockId: p.resultBlockId,
                version: 1,
                text: completed.text,
                turnId: worker.turnId,
              },
              threadId: worker.threadId,
              hostId: worker.hostId,
              terminal: worker.terminal,
              incarnationId: worker.incarnationId,
              workClosed: true,
              environment: {
                providerAccount: proof.providerAccount,
                effectivePermissions: proof.effectivePermissions,
                filesDigest: trialFilesDigest(completed.workspace),
              },
            };
        } catch {
          /* Historical completions can lack verified runtime identity. Keep their valid submissions. */
        }
      }
      const db = openWorkflowDatabase(await import("node:sqlite"), storePath);
      try {
        const checked = await receiveTrialDirectives(
          db,
          config,
          { publication: p, text: completed.text, resultVersion: 1 },
          origin,
          {
            async locate() {
              // The installed follow-up API may start fresh and has no conditional input receipt.
              // Reading the worktree receipt requires no prompt body or restart.
              const existing = await readTrialWorktree(dir, p.attempt.dispatchKey);
              return {
                route: "unavailable",
                missing: existing ? "conditional-input" : "workspace",
              };
            },
          },
        );
        write(JSON.stringify(checked));
        return checked.status === "directives-checked" ? 0 : 1;
      } finally {
        db.close();
      }
    }
    async function finishPublication(
      completed: NonNullable<Awaited<ReturnType<typeof readPublishedTrialRecord>>>,
    ) {
      try {
        const host = await readTrialWorktree(dir, completed.dispatchKey);
        if (host) {
          const record = JSON.parse(await localFile(terminalFile, 4096, 0o600));
          if (
            record.key !== completed.dispatchKey ||
            record.hostId !== host.id ||
            typeof record.handle !== "string" ||
            typeof record.incarnationId !== "string"
          )
            throw Error("Cannot identify published worker.");
          await closeTrialTerminal(host, record.handle, record.incarnationId);
        }
        // The checkout can be gone while the owned branch still needs reconciliation.
        if ((await releaseTrialWorktree(dir, { attemptKey: completed.dispatchKey })) === "pending")
          throw Error("Cleanup pending.");
      } catch {
        write('{"status":"published","cleanup":"pending"}');
        return 1;
      }
      write('{"status":"published"}');
      return 0;
    }
    if (completed) return finishPublication(completed);
    const workspace = await loadWorkspace(root, scoped);
    if (selection.separate) {
      const original = await pinnedWorkspace(projectRoot, true);
      if (original === workspace.id) throw Error("Use a separate scope trial fixture.");
      if (await present(original)) {
        const [before, current] = await Promise.all([fileStat(original), lstat(workspace.id)]);
        if (before.dev === current.dev && before.ino === current.ino)
          throw Error("Use a separate scope trial fixture.");
      }
    }
    if (scoped) {
      try {
        if (
          JSON.parse(
            await localFile(join(projectRoot, "pilot-trial-workspace.json"), 8192, 0o600),
          ) === workspace.id
        )
          throw Error("Use a separate trial fixture.");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const parent = await realpath(fileURLToPath(new URL("..", import.meta.url)));
    const deadline = Date.now() + (scoped ? 55 : 6) * 60_000;
    async function saveOnce(path: string, data: unknown) {
      const f = await open(path, "wx", 0o600);
      try {
        await f.writeFile(JSON.stringify(data));
        await f.sync();
      } finally {
        await f.close();
      }
      await syncDirectory();
    }
    async function syncDirectory() {
      const folder = await open(dir, "r");
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
    function paused(stage: string, reason?: TrialTerminalError["reason"]) {
      write(JSON.stringify({ stage, status: "preflight-paused", ...(reason && { reason }) }));
    }
    async function withPreparationLock<T>(work: () => Promise<T>) {
      const lock = await lockTrialWorktree(dir).catch(() => {
        paused("preparation-lock");
        throw Error("Trial preparation is unavailable.");
      });
      try {
        return await work();
      } finally {
        lock.close();
      }
    }
    const accountPath = () => realpath(process.env.CODEX_HOME || join(homedir(), ".codex"));
    function startupRecord(attempt: AttemptBinding, host: TrialRecoveryOrigin["host"]) {
      if (!host.startupTerminalHandle || !host.startupTerminalIncarnationId)
        throw new TrialTerminalError(
          "startup-terminal-check",
          "Missing original startup identity.",
        );
      return {
        key: attempt.dispatchKey,
        hostId: host.id,
        handle: host.startupTerminalHandle,
        incarnationId: host.startupTerminalIncarnationId,
      };
    }
    async function checkStartupClose(
      attempt: AttemptBinding,
      host: TrialRecoveryOrigin["host"],
      historical: boolean,
    ) {
      const requested = await present(closeIntent),
        verified = await present(closeReceipt);
      if (!requested && !verified) return false;
      const expected = startupRecord(attempt, host);
      if (
        !requested ||
        !isDeepStrictEqual(JSON.parse(await localFile(closeIntent, 4096, 0o600)), expected) ||
        (verified &&
          !isDeepStrictEqual(JSON.parse(await localFile(closeReceipt, 4096, 0o600)), expected)) ||
        (!verified && !historical)
      )
        throw new TrialTerminalError(
          "startup-close-uncertain",
          "The original startup closure needs independent evidence.",
        );
      return true;
    }
    async function verifyOriginal(attempt: AttemptBinding, ready: ReadyTrial) {
      const db = openWorkflowDatabase(await import("node:sqlite"), storePath, { readOnly: true });
      try {
        const row = db
          .prepare(
            `SELECT attempt, readiness FROM notion_trial WHERE trial=1
          AND receipt IS NULL AND publication IS NULL AND completed_publication IS NULL
          AND NOT EXISTS (SELECT 1 FROM notion_trial_question)
          AND NOT EXISTS (SELECT 1 FROM notion_trial_answer)`,
          )
          .get();
        if (
          !row ||
          !isDeepStrictEqual(JSON.parse(String(row.attempt)), attempt) ||
          !isDeepStrictEqual(JSON.parse(String(row.readiness)), ready)
        )
          throw Error();
      } finally {
        db.close();
      }
    }
    async function verifyHistorical(attempt: AttemptBinding, ready: ReadyTrial, account: string) {
      let stage = "recovery-binding";
      try {
        await verifyOriginal(attempt, ready);
        const selection = JSON.parse(
          await localFile(join(dir, "before-dispatch-recovery.json"), 4096, 0o600),
        );
        if (selection.dispatchKey !== attempt.dispatchKey || selection.providerAccount !== account)
          throw Error();
        stage = "recovery-existing-effect";
        for (const path of [dispatchFile, terminalFile, profileFile])
          if (await present(path)) throw Error();
        if (await present(createFile))
          throw new TrialTerminalError(
            "terminal-create-uncertain",
            "The original create requires reconciliation.",
          );
        if (await present(pausedFile)) {
          const record = JSON.parse(await localFile(pausedFile, 4096, 0o600));
          if (
            record.key !== attempt.dispatchKey ||
            !isDeepStrictEqual(record.ready, ready) ||
            (!preCreateStages.has(record.stage) &&
              ![
                "fixture",
                "terminal-preparation",
                "terminal-create",
                "startup-terminal-close",
                "startup-close-uncertain",
              ].includes(record.stage))
          )
            throw Error();
        }
        stage = "recovery-child";
        const origin = await readTrialRecoveryHost(dir, attempt.dispatchKey, parent);
        await checkStartupClose(attempt, origin.host, true);
        stage = "readiness-recheck";
        if (!sameReadiness(ready, await readNotionTrialReadiness(config, binding))) throw Error();
        stage = "recovery-sources";
        const sources = await verifyTrialRecoverySources(origin, workspace.id, account, storePath);
        stage = "recovery-inventory";
        await requireEmptyTrialHost(origin.host);
        return { ...origin, sources };
      } catch (error) {
        if (error instanceof TrialTerminalError) throw error;
        throw new TrialTerminalError(stage, "Unable to verify the original pre-dispatch attempt.");
      }
    }
    async function inspectHistorical(attempt: AttemptBinding, ready: ReadyTrial) {
      try {
        return await verifyHistorical(attempt, ready, await accountPath());
      } catch (error) {
        paused(error instanceof TrialTerminalError ? error.stage : "recovery-binding");
        throw error;
      }
    }
    const reportConfirmation = readinessReporter(write);
    async function prepareAndDispatch(
      attempt: AttemptBinding,
      ready: ReadyTrial,
      original?: Awaited<ReturnType<typeof verifyHistorical>>,
    ) {
      if (scoped && !ready.questionBlockId) throw Error("Missing open question paragraph.");
      if (scoped) reportConfirmation(ready);
      const scope = scoped ? profileFor(attempt) : undefined;
      if (await present(dispatchFile)) throw Error("Dispatch already reserved.");
      let resume: { handle: string; incarnationId: string; hostId: string } | undefined;
      try {
        const record = JSON.parse(await localFile(terminalFile, 4096, 0o600));
        if (
          record.scopeServer !== (scope && scopePaths(scope).name) ||
          record.key !== attempt.dispatchKey ||
          typeof record.handle !== "string" ||
          typeof record.incarnationId !== "string" ||
          typeof record.hostId !== "string"
        )
          throw Error("Mismatched prepared terminal");
        resume = {
          handle: record.handle,
          incarnationId: record.incarnationId,
          hostId: record.hostId,
        };
      } catch (e) {
        if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
      }
      let terminal: string;
      let host: Awaited<ReturnType<typeof acquireTrialWorktree>>;
      try {
        if (!resume && ((await present(createFile)) || (await present(profileFile))))
          throw new TrialTerminalError(
            "terminal-create-uncertain",
            "The original create requires reconciliation.",
          );
        if (original && resume)
          throw new TrialTerminalError(
            "recovery-existing-effect",
            "The original terminal changed.",
          );
        if (scope) await channelFor(attempt);
        host = original?.host ?? (await acquireTrialWorktree(dir, parent, attempt.dispatchKey));
        const closed = await checkStartupClose(attempt, host, original !== undefined);
        if (resume && resume.hostId !== host.id) throw Error("Mismatched prepared host.");
        const reservation = {
          key: attempt.dispatchKey,
          hostId: host.id,
          workspace: workspace.id,
          ...(scope ? { scopeServer: scopePaths(scope).name } : {}),
        };
        if (
          resume &&
          (await present(createFile)) &&
          !isDeepStrictEqual(JSON.parse(await localFile(createFile, 4096, 0o600)), reservation)
        )
          throw new TrialTerminalError("terminal-resume", "Mismatched terminal creation record.");
        terminal = await prepareTrialTerminal(workspace.id, {
          host,
          requireEmptyHost: original !== undefined || closed,
          recordStartupClose: (phase) =>
            saveOnce(
              phase === "requested" ? closeIntent : closeReceipt,
              startupRecord(attempt, host),
            ),
          beforeCreate: async (account) => {
            if (
              original &&
              !isDeepStrictEqual(original, await verifyHistorical(attempt, ready, account))
            )
              throw new TrialTerminalError("recovery-child", "The original trial child changed.");
            if (original && (await present(closeIntent)) && !(await present(closeReceipt)))
              await saveOnce(closeReceipt, startupRecord(attempt, host));
            await saveOnce(createFile, reservation);
          },
          ...(scope
            ? {
                scope,
                onVerifiedProfile: async (proof: {
                  providerAccount: string;
                  effectivePermissions: string;
                }) => {
                  const record = JSON.parse(await localFile(terminalFile, 4096, 0o600));
                  const bound = {
                    key: attempt.dispatchKey,
                    hostId: host.id,
                    handle: record.handle,
                    incarnationId: record.incarnationId,
                    ...proof,
                  };
                  try {
                    await saveOnce(profileFile, bound);
                  } catch (err) {
                    if (
                      (err as NodeJS.ErrnoException).code !== "EEXIST" ||
                      !isDeepStrictEqual(
                        JSON.parse(await localFile(profileFile, 4096, 0o600)),
                        bound,
                      )
                    )
                      throw err;
                  }
                },
              }
            : {}),
          ...(resume
            ? { resumeHandle: resume.handle, resumeIncarnationId: resume.incarnationId }
            : {}),
          onCreated: (handle, incarnationId) =>
            saveOnce(terminalFile, {
              key: attempt.dispatchKey,
              ...(scope ? { scopeServer: scopePaths(scope).name } : {}),
              hostId: host.id,
              handle,
              incarnationId,
            }),
        });
        try {
          const current = await readNotionTrialReadiness(config, binding);
          if (!sameReadiness(ready, current)) throw Error("Trial changed before dispatch.");
        } catch {
          throw new TrialTerminalError(
            "readiness-recheck",
            "Could not confirm the original submission.",
          );
        }
      } catch (e) {
        const stage = e instanceof TrialTerminalError ? e.stage : "terminal-preparation";
        const reason = e instanceof TrialTerminalError ? e.reason : undefined;
        paused(stage, reason);
        // This callback has not issued an Orca dispatch. If terminal creation itself was
        // ambiguous, require inspection rather than opening a second terminal.
        if (
          (!original || (await present(createFile)) || (await present(terminalFile))) &&
          !(await present(pausedFile))
        )
          await saveOnce(pausedFile, {
            key: attempt.dispatchKey,
            ready,
            stage,
            ...(reason && { reason }),
          });
        throw e;
      }
      if (await present(pausedFile)) {
        await unlink(pausedFile);
        await syncDirectory();
      }
      write('{"stage":"dispatching"}');
      return scoped
        ? startTrialDispatch(
            dir,
            workspace.id,
            terminal,
            attempt,
            binding.instruction,
            host.id,
            true,
          )
        : startTrialDispatch(dir, workspace.id, terminal, attempt, binding.instruction, host.id);
    }
    const start: NotionTrialRunOptions["start"] = (attempt, ready) =>
      withPreparationLock(() => prepareAndDispatch(attempt, ready));
    const reconcileExisting = (attempt: AttemptBinding, ready: ReadyTrial) =>
      lookupTrialDispatch(dir, workspace.id, attempt, undefined, {
        instruction: binding.instruction,
        scope: scoped,
        async verify({ terminal, hostId, incarnationId }) {
          await verifyOriginal(attempt, ready);
          const confirm = async () => {
            if (!sameReadiness(ready, await readNotionTrialReadiness(config, binding)))
              throw Error("Original submission changed before assignment.");
          };
          await confirm();
          const { host } = await readTrialRecoveryHost(dir, attempt.dispatchKey, parent);
          const record = JSON.parse(await localFile(terminalFile, 4096, 0o600));
          const scope = scoped ? profileFor(attempt) : undefined;
          if (
            host.id !== hostId ||
            record.key !== attempt.dispatchKey ||
            record.hostId !== hostId ||
            record.handle !== terminal ||
            record.incarnationId !== incarnationId ||
            record.scopeServer !== (scope && scopePaths(scope).name)
          )
            throw Error("The prepared worker changed.");
          if (scope) await channelFor(attempt);
          const verified = await prepareTrialTerminal(workspace.id, {
            host,
            requireVerifiedInventory: true,
            resumeHandle: terminal,
            resumeIncarnationId: incarnationId,
            ...(scope && {
              scope,
              onVerifiedProfile: async (proof) => {
                const prior = JSON.parse(await localFile(profileFile, 4096, 0o600));
                if (
                  !isDeepStrictEqual(prior, {
                    key: attempt.dispatchKey,
                    hostId,
                    handle: terminal,
                    incarnationId,
                    ...proof,
                  })
                )
                  throw Error("The original worker permissions changed.");
              },
            }),
          });
          if (verified !== terminal) throw Error("The original worker is unavailable.");
          await confirm();
          await verifyOriginal(attempt, ready);
        },
      });
    const lookup: NonNullable<NotionTrialRunOptions["lookup"]> = async (attempt, ready) => {
      if (recovering)
        return withPreparationLock(async () => {
          const original = await inspectHistorical(attempt, ready);
          return prepareAndDispatch(attempt, ready, original);
        });
      if (await present(dispatchFile))
        return withPreparationLock(() => reconcileExisting(attempt, ready));
      if (!(await present(pausedFile))) {
        paused(
          (await present(createFile)) && !(await present(terminalFile))
            ? "terminal-create-uncertain"
            : "recovery-evidence-required",
        );
        return;
      }
      return withPreparationLock(async () => {
        if (await present(dispatchFile)) return reconcileExisting(attempt, ready);
        const record = JSON.parse(await localFile(pausedFile, 4096, 0o600));
        if (record.key !== attempt.dispatchKey || !isDeepStrictEqual(record.ready, ready))
          throw Error("Invalid preflight record.");
        if ((await present(createFile)) && !(await present(terminalFile))) {
          paused("terminal-create-uncertain");
          return;
        }
        if (!(await present(terminalFile)) && !preCreateStages.has(record.stage)) {
          paused("recovery-evidence-required");
          return;
        }
        await verifyOriginal(attempt, ready);
        if (!sameReadiness(ready, await readNotionTrialReadiness(config, binding)))
          throw Error("Trial changed before recovery.");
        return prepareAndDispatch(attempt, ready);
      });
    };
    let last = "";
    while (true) {
      const result = await runNotionTrial({
        config,
        binding,
        workspace,
        storePath,
        ...(check
          ? {
              preparationRecovery: (attempt: AttemptBinding, ready: ReadyTrial) =>
                withPreparationLock(async () => {
                  await inspectHistorical(attempt, ready);
                }),
            }
          : recovering
            ? { preparationRecovery: "resume" as const }
            : {}),
        ...(scoped
          ? {
              scope: {
                channel: channelFor,
                read: async (attempt, receipt, id) =>
                  readTrialScopeCall(
                    dir,
                    workspace.id,
                    await accountPath(),
                    attempt,
                    receipt,
                    scopePaths(profileFor(attempt)).name,
                    id,
                  ),
              },
            }
          : {}),
        start,
        lookup,
        read: async (attempt, receipt) =>
          readTrialDispatch(dir, workspace.id, await accountPath(), attempt, receipt),
        observeReservedAnswer: async (worker, input) =>
          readTrialReservedAnswer(dir, workspace.id, await accountPath(), worker, input),
        readFollowUp: async (delivery) =>
          readTrialFollowUpReport(dir, workspace.id, await accountPath(), delivery),
      });
      recovering = false;
      if (result.status === "before-dispatch-verified") {
        write(JSON.stringify(result));
        return 0;
      }
      if (result.status === "published") {
        const saved = await readPublishedTrialRecord(storePath, config, binding);
        return saved ? await finishPublication(saved) : 1;
      }
      if (result.status === "confirmation-pending") {
        reportConfirmation({
          status: "held",
          reason: result.reason ?? "confirmation-required",
          mismatchCount: result.mismatchCount,
        });
      } else {
        const message = JSON.stringify(result);
        if (message !== last) write(message);
        last = message;
      }
      const interval = scoped ? scopePollInterval(result) : undefined;
      if (interval !== undefined) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return 1;
        await wait(Math.min(remaining, interval));
        if (Date.now() >= deadline) return 1;
        continue;
      }
      if (result.status === "question-open" || result.status === "answer-delivered") return 0;
      if (result.status !== "report-pending" || Date.now() >= deadline) return 1;
      await wait(3000);
    }
  } catch {
    write('{"status":"incomplete"}');
    return 1;
  } finally {
    if (channel)
      await channel.then(
        (c) => c.close(),
        () => {},
      );
  }
}
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await notionTrialRunCommand(process.argv.slice(2), (s) =>
    process.stdout.write(s + "\n"),
  );
}
