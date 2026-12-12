import { types } from "node:util";
import type { IntegerTokens } from "../strict-json.js";
import { parseEntityId, type EntityIdKind } from "../domain/index.js";

/** Copy only own enumerable data fields before reading an arbitrary in-process input. */
export function record(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value)) return;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return;
  const data = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) return;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return;
    const member: unknown = descriptor.value;
    if (member === undefined) return;
    data[key] = member;
  }
  return data;
}

export function entity<K extends EntityIdKind>(kind: K, value: unknown) {
  if (typeof value !== "string") return undefined;
  const parsed = parseEntityId(kind, value);
  return parsed.ok ? parsed.value : undefined;
}

export function exactInteger(
  owner: unknown,
  key: string,
  value: unknown,
  tokens: IntegerTokens | undefined,
  minimum: 0 | 1 = 1,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    !Object.is(value, -0) &&
    (tokens === undefined ||
      (typeof owner === "object" && owner !== null && tokens.get(owner)?.has(key) === true))
  );
}
