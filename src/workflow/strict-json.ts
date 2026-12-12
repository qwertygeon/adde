export type IntegerTokens = WeakMap<object, Set<string>>;

/** Inspect property names after JSON.parse has verified the grammar. */
function duplicateKeys(text: string, rootIntegers?: Set<string>) {
  const all = new Set<string>();
  const root = new Set<string>();
  const objects: Set<string>[] = [];
  // Second-level duplicates belong to their specific root member.
  const members = new Map<string, Set<string>>();
  let member = "";
  for (let index = 0; index < text.length; index += 1) {
    const token = text[index];
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token === '"') {
      const start = index;
      for (index += 1; text[index] !== '"'; index += 1) {
        if (text[index] === "\\") index += 1;
      }
      let next = index + 1;
      while (/[ \t\r\n]/.test(text[next] ?? "")) next += 1;
      if (text[next] !== ":") continue;
      const keys = objects[objects.length - 1]!;
      const key = JSON.parse(text.slice(start, index + 1)) as string;
      if (objects.length === 1) {
        member = key;
        if (rootIntegers && /^[ \t\r\n]*(?:0|[1-9][0-9]*)[ \t\r\n]*[,}]/.test(text.slice(next + 1)))
          rootIntegers.add(key);
      }
      if (keys.has(key)) {
        all.add(key);
        if (objects.length === 1) root.add(key);
        if (objects.length === 2) {
          let names = members.get(member);
          if (!names) members.set(member, (names = new Set()));
          names.add(key);
        }
      }
      keys.add(key);
    }
  }
  return { all, root, members };
}

/** A submission has only root integer fields. Walk the source iteratively
 * so deep invalid structures cannot overflow JSON.parse's reviver stack.
 * Only the grammar check itself can reject input for a syntax error. */
export function parseSubmissionJson(text: string) {
  let input: unknown;
  try {
    input = JSON.parse(text) as unknown;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const rootIntegers = new Set<string>();
  const duplicates = duplicateKeys(text, rootIntegers);
  return { input, rootIntegers, duplicates };
}

/** Preserve information that JSON.parse discards. The parsed value still requires schema checks. */
export function parseJsonTokens(text: string) {
  const tokens: IntegerTokens = new WeakMap();
  let input: unknown;
  try {
    input = JSON.parse(
      text,
      function (this: object, key: string, value: unknown, context?: { source: string }) {
        // Node 24 provides the original numeric token before its precision is lost.
        if (typeof value === "number" && context && /^(?:0|[1-9][0-9]*)$/.test(context.source)) {
          let fields = tokens.get(this);
          if (!fields) tokens.set(this, (fields = new Set()));
          fields.add(key);
        }
        return value;
      },
    );
  } catch {
    return undefined;
  }
  return { input, tokens, duplicates: duplicateKeys(text) };
}
