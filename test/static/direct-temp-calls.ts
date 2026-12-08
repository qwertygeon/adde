import { readdirSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const printer = ts.createPrinter({ removeComments: true });
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const testCallbacks = new Set([
  "it",
  "test",
  "describe",
  "beforeEach",
  "beforeAll",
  "afterEach",
  "afterAll",
]);

export interface TempCall {
  file: string;
  line: number;
  column: number;
  site: string;
}

export type TempSites = Readonly<Record<string, readonly string[]>>;

export function testSourcePaths(): string[] {
  return readdirSync(join(root, "test"), { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        sourceExtensions.has(extname(entry.name)) &&
        !/\.d\.[cm]?ts$/.test(entry.name),
    )
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

function callScope(node: ts.Node): string {
  const names: string[] = [];
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) {
      if (at.name) names.push(at.name.getText());
    } else if (ts.isConstructorDeclaration(at)) {
      names.push((at.parent.name?.getText() ?? "") + ".constructor");
    } else if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
      const parent = at.parent;
      if (ts.isVariableDeclaration(parent)) names.push(parent.name.getText());
      if (!ts.isCallExpression(parent)) continue;
      // it.each(...)(제목, 본문), it.skipIf(...), 일반 it 및 훅의 실제 콜백.
      let callee = parent.expression;
      while (ts.isCallExpression(callee) || ts.isPropertyAccessExpression(callee))
        callee = callee.expression;
      if (!ts.isIdentifier(callee) || !testCallbacks.has(callee.text)) continue;
      const title = parent.arguments[0];
      names.push(
        title && ts.isStringLiteralLike(title) ? `${callee.text} ${title.text}` : callee.text,
      );
    }
  }
  return names.reverse().join(" > ") || "<module>";
}

function nodeAllocator(call: ts.CallExpression, checker: ts.TypeChecker): string | undefined {
  const declaration = checker.getResolvedSignature(call)?.declaration;
  if (!declaration || !ts.isFunctionDeclaration(declaration) || !declaration.name) return;
  const name = declaration.name.text;
  if (name !== "mkdtemp" && name !== "mkdtempSync") return;
  if (!declaration.getSourceFile().isDeclarationFile || !ts.isModuleBlock(declaration.parent))
    return;
  const module = declaration.parent.parent.name;
  if (!ts.isStringLiteral(module)) return;
  const origin = module.text.replace(/^node:/, "");
  if (origin === "fs" || origin === "fs/promises") return origin + "." + name;
}

/** 호출 서명의 Node 선언을 확인해 일반·별칭·동적 import와 로컬 대역을 구별한다. */
export function findTempCalls(
  files: readonly string[],
  memory: ReadonlyMap<string, string> = new Map(),
): TempCall[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    allowJs: true,
    types: ["node"],
    noEmit: true,
  };
  const host = ts.createCompilerHost(options, true);
  const fromDisk = host.getSourceFile.bind(host);
  host.getSourceFile = (file, version, ...rest) => {
    const text = memory.get(relative(root, file));
    return text === undefined
      ? fromDisk(file, version, ...rest)
      : ts.createSourceFile(file, text, version, true);
  };
  const program = ts.createProgram(
    files.map((file) => resolve(root, file)),
    options,
    host,
  );
  const checker = program.getTypeChecker();
  const calls: TempCall[] = [];
  for (const file of files) {
    const source = program.getSourceFile(resolve(root, file));
    if (!source) throw new Error(`시험 소스를 읽을 수 없습니다: ${file}`);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const api = nodeAllocator(node, checker);
        if (api) {
          const sf = node.getSourceFile();
          const position = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          const args = node.arguments.map((arg) =>
            printer.printNode(ts.EmitHint.Expression, arg, sf),
          );
          calls.push({
            file,
            line: position.line + 1,
            column: position.character + 1,
            site: `${callScope(node)} | ${api}(${args.join(", ")})`,
          });
        }
      }
      node.forEachChild(visit);
    }
    visit(source);
  }
  return calls;
}

/** 같은 위치의 예외도 한 번만 소비한다. 이식으로 없어진 호출은 제거할 행을 되돌려 준다. */
export function compareTempCalls(calls: readonly TempCall[], groups: readonly TempSites[]) {
  const remaining = new Set<string>();
  for (const group of groups) {
    for (const [file, sites] of Object.entries(group)) {
      for (const site of sites) {
        const key = `${file} · ${site}`;
        if (remaining.has(key)) throw new Error(`중복된 임시 폴더 호출 기준: ${key}`);
        remaining.add(key);
      }
    }
  }
  const added: string[] = [];
  for (const { file, line, column, site } of calls) {
    if (!remaining.delete(`${file} · ${site}`)) added.push(`${file}:${line}:${column} · ${site}`);
  }
  return { added, removed: [...remaining].sort() };
}
