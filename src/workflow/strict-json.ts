export type IntegerTokens = WeakMap<object, Set<string>>;

/** Inspect property names after JSON.parse has verified the grammar. */
function duplicateKeys(text: string) {
  const all = new Set<string>();
  const root = new Set<string>();
  const objects: Set<string>[] = [];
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
      if (keys.has(key)) {
        all.add(key);
        if (objects.length === 1) root.add(key);
      }
      keys.add(key);
    }
  }
  return { all, root };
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
