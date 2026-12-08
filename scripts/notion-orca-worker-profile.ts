import { pathToFileURL } from "node:url";
import { buildNotionOrcaWorkerCodexArgs } from "../src/pilot/notion-orca/codex-profile.js";

const maxInputBytes = 64 * 1024;
const usage = [
  "Usage: pnpm exec tsx scripts/notion-orca-worker-profile.ts [--scope-tool | --help]",
  "Read one JSON array of MCP server names from stdin and write one JSON argv array to stdout.",
  "With --scope-tool, read an object with servers, dispatchKey and the private controller directory.",
].join("\n");
const invalidInput = "Invalid Notion-Orca worker profile input.";

async function readInventory(input: AsyncIterable<Buffer>): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) throw new Error("Profile input exceeds the byte limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as unknown;
}

export async function notionOrcaWorkerProfileCommand(
  argv: string[],
  input: AsyncIterable<Buffer>,
  write: (message: string, isError?: boolean) => void,
): Promise<number> {
  if (argv.length === 1 && argv[0] === "--help") {
    write(usage);
    return 0;
  }
  const scoped = argv.length === 1 && argv[0] === "--scope-tool";
  if (argv.length !== 0 && !scoped) {
    write(invalidInput, true);
    return 2;
  }

  let profile: string[];
  try {
    const raw = await readInventory(input);
    if (scoped) {
      if (
        !raw ||
        typeof raw !== "object" ||
        !("servers" in raw) ||
        !("dispatchKey" in raw) ||
        typeof raw.dispatchKey !== "string" ||
        !("directory" in raw) ||
        typeof raw.directory !== "string"
      )
        throw Error();
      profile = buildNotionOrcaWorkerCodexArgs(raw.servers, {
        dispatchKey: raw.dispatchKey,
        directory: raw.directory,
      });
    } else profile = buildNotionOrcaWorkerCodexArgs(raw);
  } catch {
    // Parser and stream errors can contain input data.
    write(invalidInput, true);
    return 2;
  }
  write(JSON.stringify(profile));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await notionOrcaWorkerProfileCommand(
    process.argv.slice(2),
    process.stdin,
    (message, isError) => {
      (isError ? process.stderr : process.stdout).write(message + "\n");
    },
  );
}
