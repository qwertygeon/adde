import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { readNotionOnce, type NotionReadConfig } from "../src/pilot/notion-orca/read.js";
import { defaultBase, isSafeSegment, projectPaths } from "../src/shared/paths.js";

const usage = "Usage: pnpm exec tsx scripts/notion-read.ts --project <name>";
const incomplete =
  "Notion 조회 미완료. 프로젝트 .env의 0600 권한과 설정, 두 자료원의 읽기 권한·스키마 및 연결을 확인하세요.";

export async function readNotionProjectConfig(
  base: string,
  project: string,
): Promise<NotionReadConfig> {
  const paths = projectPaths(await realpath(base), project);
  if ((await realpath(paths.root)) !== paths.root) throw new Error("Invalid project directory");
  const file = await open(
    paths.envFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid?.()) {
      throw new Error("Invalid project file");
    }
    const {
      NOTION_TOKEN: token,
      NOTION_INBOX_DATA_SOURCE_ID: inboxId,
      NOTION_WORK_DATA_SOURCE_ID: workId,
    } = parseEnv(await file.readFile("utf8"));
    if (!token || !inboxId || !workId) throw new Error("Missing project settings");
    return { token, inboxId, workId };
  } finally {
    await file.close();
  }
}

export async function notionReadCommand(argv: string[], base?: string, http?: typeof fetch) {
  if (argv.length === 1 && argv[0] === "--help") return { code: 0, message: usage };
  const project = argv[1];
  if (argv.length !== 2 || argv[0] !== "--project" || !project || !isSafeSegment(project)) {
    return { code: 2, message: usage };
  }
  try {
    const config = await readNotionProjectConfig(base ?? defaultBase(), project);
    const result = await readNotionOnce(config, http);
    if (result.status === "complete") {
      const { submitted, instructionsRead, held, authorsObserved, awaitingConfirmation } =
        result.counts;
      return {
        code: 0,
        message: `submitted=${submitted} instructions_read=${instructionsRead} held=${held} authors_observed=${authorsObserved} awaiting_confirmation=${awaitingConfirmation}`,
      };
    }
  } catch {
    // Filesystem errors can contain the private path. Emit the fixed notice below.
  }
  return { code: 1, message: incomplete };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, message } = await notionReadCommand(process.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(message + "\n");
  process.exitCode = code;
}
