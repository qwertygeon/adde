import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  isConfirmationWait,
  publicTrialHold,
  readNotionTrialReadiness,
  type NotionTrialBinding,
  type NotionTrialReadiness,
} from "../src/pilot/notion-orca/trial-readiness.js";
import { defaultBase, projectPaths } from "../src/shared/paths.js";
import { readNotionProjectConfig } from "./notion-read.js";
import { notionId } from "../src/pilot/notion-orca/read-response.js";

const project = "notion-orca-pilot";
const intervalMs = 30_000;
const maxBindingBytes = 512_000;
const usage = [
  `Usage: pnpm exec tsx scripts/notion-trial-watch.ts --project ${project} [--watch] [--scope-tool [--trial phone-02]]`,
  `Check once, or wait ${intervalMs / 1000} seconds between checks while confirmation is required.`,
  "Ctrl-C stops watching. Exit 0 means ready. Exit 1 means held or incomplete.",
].join("\n");

/** The pilot has one additional scoped trial. No caller-supplied filesystem path is accepted. */
export function parseTrialSelector(args: string[]) {
  const index = args.indexOf("--trial");
  if (index < 0) return { flags: args, separate: false };
  if (!args.includes("--scope-tool") || args[index + 1] !== "phone-02") return;
  return { flags: [...args.slice(0, index), ...args.slice(index + 2)], separate: true };
}

export async function readTrialBinding(
  root: string,
  signal: AbortSignal,
  filename: "pilot-trial-binding.json" | "pilot-scope-binding.json" = "pilot-trial-binding.json",
): Promise<NotionTrialBinding> {
  const file = await open(
    join(root, filename),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o600 ||
      info.size > maxBindingBytes
    ) {
      throw new Error("Invalid trial binding file");
    }
    const contents = await file.readFile({ encoding: "utf8", signal });
    return JSON.parse(contents) as NotionTrialBinding;
  } finally {
    await file.close();
  }
}

export async function readTrialSelection(
  projectRoot: string,
  signal: AbortSignal,
  scoped: boolean,
  separate: boolean,
) {
  let root = projectRoot;
  if (separate) {
    const parent = join(projectRoot, "scope-trials");
    root = join(parent, "phone-02");
    const group = await lstat(parent),
      folder = await lstat(root);
    if (
      !scoped ||
      (await realpath(root)) !== root ||
      !group.isDirectory() ||
      group.uid !== process.getuid?.() ||
      (group.mode & 0o022) !== 0 ||
      !folder.isDirectory() ||
      folder.uid !== process.getuid?.() ||
      (folder.mode & 0o7777) !== 0o700
    )
      throw Error("Invalid private trial directory.");
  }
  const binding = await readTrialBinding(
    root,
    signal,
    scoped ? "pilot-scope-binding.json" : "pilot-trial-binding.json",
  );
  if (separate) {
    const selected = [notionId(binding.submissionId), notionId(binding.pageId)];
    if (!selected[0] || !selected[1] || selected[0] === selected[1])
      throw Error("Invalid separate trial binding.");
    for (const name of ["pilot-scope-binding.json", "pilot-trial-binding.json"] as const) {
      let original;
      try {
        original = await readTrialBinding(projectRoot, signal, name);
      } catch (error) {
        if (
          name === "pilot-trial-binding.json" &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        )
          continue;
        throw error;
      }
      const prior = [notionId(original.submissionId), notionId(original.pageId)];
      if (prior.some((id) => !id || selected.includes(id)))
        throw Error("Trial pages must be distinct.");
    }
  }
  return { root, binding };
}

/** The first sample keeps the one-shot JSON format. Timestamp subsequent changes at observation. */
export function readinessReporter(write: (line: string) => void) {
  let previous: string | undefined;
  return (result: NotionTrialReadiness | { status: "interrupted" }) => {
    const visible = result.status === "held" ? publicTrialHold(result) : { status: result.status };
    const line = JSON.stringify(visible);
    if (line === previous) return;
    write(
      previous === undefined
        ? line
        : JSON.stringify({ ...visible, observedAt: new Date().toISOString() }),
    );
    previous = line;
  };
}

export async function notionTrialWatchCommand(
  argv: string[],
  signal: AbortSignal,
  write: (message: string, isError?: boolean) => void,
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    write(usage);
    return 0;
  }
  const selection = parseTrialSelector(argv.slice(2));
  const flags = selection?.flags ?? [],
    watch = flags.includes("--watch");
  if (
    !selection ||
    argv[0] !== "--project" ||
    argv[1] !== project ||
    flags.length !== new Set(flags).size ||
    flags.some((f) => f !== "--watch" && f !== "--scope-tool")
  ) {
    write(usage, true);
    return 2;
  }

  const report = readinessReporter(write);
  try {
    signal.throwIfAborted();
    const base = await realpath(defaultBase());
    const config = await readNotionProjectConfig(base, project);
    signal.throwIfAborted();
    const { binding } = await readTrialSelection(
      projectPaths(base, project).root,
      signal,
      flags.includes("--scope-tool"),
      selection.separate,
    );
    const http: typeof fetch = (input, options) =>
      fetch(input, {
        ...options,
        signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
      });

    while (true) {
      signal.throwIfAborted();
      const result = await readNotionTrialReadiness(config, binding, http);
      signal.throwIfAborted();
      report(result);
      if (result.status === "ready") return 0;
      if (!watch || !isConfirmationWait(result)) return 1;
      await delay(intervalMs, undefined, { signal });
    }
  } catch {
    // Filesystem and network errors can contain paths, IDs, or user data.
    if (signal.aborted) {
      report({ status: "interrupted" });
      return signal.reason === "SIGTERM" ? 143 : 130;
    }
    report({ status: "incomplete" });
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const interrupt = () => controller.abort("SIGINT");
  const terminate = () => controller.abort("SIGTERM");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    process.exitCode = await notionTrialWatchCommand(
      process.argv.slice(2),
      controller.signal,
      (message, isError) => {
        (isError ? process.stderr : process.stdout).write(message + "\n");
      },
    );
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
