import { canonicalJson, err, ok, type Result } from "../domain/index.js";

export interface EventLineLimits {
  readonly maxLineBytes: number;
  readonly remainingCommitBytes: number;
  readonly maxDepth: number;
}

export type BoundedEventJsonError =
  "event_bytes_exceeded" | "result_bytes_exceeded" | "event_depth_exceeded" | "invalid_json_value";

const STRING_CHUNK_SIZE = 1024;

class EncodingFailure {
  constructor(readonly code: BoundedEventJsonError) {}
}

function canonicalFragment(value: unknown): string {
  const json = canonicalJson(value);
  if (!json.ok) throw new EncodingFailure("invalid_json_value");
  return json.value;
}

function* stringFragments(value: string): Generator<string> {
  yield '"';
  let start = 0;
  while (start < value.length) {
    let end = Math.min(start + STRING_CHUNK_SIZE, value.length);
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    yield canonicalFragment(value.slice(start, end)).slice(1, -1);
    start = end;
  }
  yield '"';
}

// The codec supplies a normalized event with plain containers and JSON scalar values.
function* fragments(value: unknown, depth: number, maxDepth: number): Generator<string> {
  if (typeof value === "string") {
    yield* stringFragments(value);
    return;
  }
  if (value === null || typeof value !== "object") {
    yield canonicalFragment(value);
    return;
  }
  if (depth >= maxDepth) throw new EncodingFailure("event_depth_exceeded");
  if (Array.isArray(value)) {
    yield "[";
    for (const [index, item] of value.entries()) {
      if (index !== 0) yield ",";
      yield* fragments(item, depth + 1, maxDepth);
    }
    yield "]";
    return;
  }
  yield "{";
  const record = value as Record<string, unknown>;
  for (const [index, key] of Object.keys(record).sort().entries()) {
    if (index !== 0) yield ",";
    yield* stringFragments(key);
    yield ":";
    yield* fragments(record[key], depth + 1, maxDepth);
  }
  yield "}";
}

export function boundedEventJson(
  event: object,
  limits: EventLineLimits,
): Result<{ readonly line: string; readonly byteLength: number }, BoundedEventJsonError> {
  // Charge the terminating LF before collecting any JSON fragments.
  let byteLength = 1;
  if (limits.maxLineBytes < byteLength) return err("event_bytes_exceeded");
  if (limits.remainingCommitBytes < byteLength) return err("result_bytes_exceeded");
  const parts: string[] = [];
  try {
    for (const fragment of fragments(event, 0, limits.maxDepth)) {
      const nextBytes = Buffer.byteLength(fragment, "utf8");
      if (nextBytes > limits.maxLineBytes - byteLength) return err("event_bytes_exceeded");
      if (nextBytes > limits.remainingCommitBytes - byteLength) return err("result_bytes_exceeded");
      byteLength += nextBytes;
      parts.push(fragment);
    }
  } catch (error) {
    if (!(error instanceof EncodingFailure)) throw error;
    return err(error.code);
  }
  return ok({ line: parts.join(""), byteLength });
}
