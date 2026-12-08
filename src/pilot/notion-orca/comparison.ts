import { z } from "zod";

/** The read-only workspace contains one guide example and its saved help entry. */
export interface ExampleWorkspace {
  id: string;
  guide: string;
  help: string;
}

const commandLine = z.object({ line: z.number().int().positive(), command: z.string().min(1) });
export const evidenceSchema = z.object({ guide: commandLine, help: commandLine });
export type ComparisonEvidence = z.infer<typeof evidenceSchema>;

function singleCommand(text: string, pattern: RegExp): z.infer<typeof commandLine> | undefined {
  let found;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const command = pattern.exec(line.trim())?.[1];
    if (!command) continue;
    if (found) return undefined;
    found = { line: index + 1, command };
  }
  return found;
}

export function compareExample(workspace: ExampleWorkspace): ComparisonEvidence | undefined {
  const guide = singleCommand(workspace.guide, /^`([a-z][\w-]* [a-z][\w-]*)`$/);
  const help = singleCommand(workspace.help, /^([a-z][\w-]* [a-z][\w-]*)(?:\s{2,}|\t|$)/);
  return guide && help ? { guide, help } : undefined;
}

export function renderComparison({ guide, help }: ComparisonEvidence, version: number): string {
  return [
    `안내서.md ${guide.line}행: \`${guide.command}\``,
    `help.txt ${help.line}행: \`${help.command}\``,
    guide.command === help.command
      ? "두 파일의 명령 예시가 일치합니다."
      : `수정 제안: 안내서의 \`${guide.command}\`를 \`${help.command}\`로 변경하세요.`,
    `지시 버전 ${version} · 두 파일의 내용을 비교했습니다. 실제 CLI 실행은 미검증입니다.`,
  ].join("\n");
}
