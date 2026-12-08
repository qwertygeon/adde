/** The three user-authored sections, before intake or versioning. */
export interface ReadInstruction {
  goal: string;
  constraints: string;
  completion: string;
}

export type JsonObject = Record<string, unknown>;

export function requireValue(condition: unknown): asserts condition {
  if (!condition) throw new Error("Incomplete Notion response");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  requireValue(isObject(value));
  return value;
}

export function notionId(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const parts = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i;
  if (parts.test(value)) return value.replace(parts, "$1-$2-$3-$4-$5").toLowerCase();
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) return value.toLowerCase();
}

export function dataSourceSchema(value: unknown, expectedId: string) {
  const source = object(value);
  requireValue(
    source.object === "data_source" && notionId(source.id) === expectedId && !source.in_trash,
  );
  const properties = object(source.properties);
  const titles = Object.values(properties)
    .map(object)
    .filter((p) => p.type === "title");
  const titleId = titles[0]?.id;
  requireValue(titles.length === 1 && typeof titleId === "string" && titleId.length > 0);
  return { properties, titleId };
}

export interface Property {
  id: string;
  type: string;
}

export function inboxFields(properties: JsonObject, workId: string, submissionKind = "실행 요청") {
  function field(name: string, types: string[], option?: string): Property {
    const p = object(properties[name]);
    requireValue(
      typeof p.id === "string" &&
        p.id.length > 0 &&
        typeof p.type === "string" &&
        types.includes(p.type),
    );
    const settings = object(p[p.type]);
    if (option !== undefined) {
      requireValue(
        Array.isArray(settings.options) && settings.options.some((o) => object(o).name === option),
      );
    } else {
      requireValue(notionId(settings.data_source_id) === workId);
    }
    return { id: p.id, type: p.type };
  }
  const kind = field("종류", ["select"], submissionKind);
  const status = field("처리 상태", ["select", "status"], "제출됨");
  const work = field("작업", ["relation"]);
  requireValue(new Set([kind.id, status.id, work.id]).size === 3);
  return { kind, status, work };
}

export function pageFromSource(value: unknown, sourceId: string, expectedPageId?: string) {
  const page = object(value);
  const id = notionId(page.id);
  requireValue(page.object === "page" && id);
  const parent = object(page.parent);
  requireValue(typeof parent.type === "string");
  requireValue(page.is_archived === undefined || typeof page.is_archived === "boolean");
  requireValue(page.in_trash === undefined || typeof page.in_trash === "boolean");
  if (parent.type !== "data_source_id" || (expectedPageId && id !== expectedPageId)) return;
  const parentId = notionId(parent.data_source_id);
  requireValue(parentId);
  if (parentId === sourceId) {
    return { page, id, unavailable: page.in_trash === true || page.is_archived === true };
  }
}

export function propertyValue(page: JsonObject, field: Property) {
  const matches = Object.values(object(page.properties))
    .map(object)
    .filter((p) => p.id === field.id);
  const value = matches[0];
  requireValue(matches.length === 1 && value?.type === field.type);
  return value;
}

export function submittedRequest(
  page: JsonObject,
  fields: ReturnType<typeof inboxFields>,
  submissionKind = "실행 요청",
) {
  function optionName(field: Property) {
    const choice = propertyValue(page, field)[field.type];
    if (choice === null) return null;
    const name = object(choice).name;
    requireValue(typeof name === "string");
    return name;
  }
  if (optionName(fields.kind) !== submissionKind || optionName(fields.status) !== "제출됨") return;
  const work = propertyValue(page, fields.work);
  requireValue(Array.isArray(work.relation));
  const link: unknown = work.relation[0];
  const pageId =
    work.has_more === false && work.relation.length === 1 && isObject(link)
      ? notionId(link.id)
      : undefined;
  const author = page.created_by;
  return {
    pageId,
    authorObserved: isObject(author) && author.object === "user" && !!notionId(author.id),
  };
}

/** Cursors belong to a single list, including an individual page's children. */
export async function* listItems(load: (cursor?: string) => Promise<unknown>) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const list = object(await load(cursor));
    requireValue(
      list.object === "list" && Array.isArray(list.results) && typeof list.has_more === "boolean",
    );
    if (list.request_status !== undefined)
      requireValue(object(list.request_status).type === "complete");
    if (list.has_more) {
      const next = list.next_cursor;
      requireValue(typeof next === "string" && next.trim() !== "" && !seen.has(next));
      seen.add(next);
      cursor = next;
    } else {
      requireValue(list.next_cursor === null);
      cursor = undefined;
    }
    for (const item of list.results as unknown[]) yield item;
  } while (cursor !== undefined);
}

export function richText(value: unknown): string {
  const runs = object(value).rich_text;
  requireValue(Array.isArray(runs));
  return runs
    .map((run: unknown) => {
      const text = object(run).plain_text;
      requireValue(typeof text === "string");
      return text;
    })
    .join("");
}

const sections = new Map<string, keyof ReadInstruction>([
  ["목표", "goal"],
  ["범위와 제약", "constraints"],
  ["완료 기준", "completion"],
]);

export async function readInstruction(
  blocks: AsyncIterable<unknown>,
  pageId: string,
  observe?: (block: JsonObject, inInstruction: boolean) => void,
): Promise<ReadInstruction | undefined> {
  const paragraphs = new Map<keyof ReadInstruction, string[]>();
  let current: string[] | undefined;
  let ambiguous = false;
  for await (const item of blocks) {
    const block = object(item);
    requireValue(block.object === "block" && typeof block.type === "string");
    if (block.parent !== undefined) {
      const parent = object(block.parent);
      requireValue(
        (parent.type === "page_id" || parent.type === "block_id") &&
          notionId(parent[parent.type]) === pageId,
      );
    }
    if (block.in_trash) continue;
    let inInstruction = false;
    if (block.type.startsWith("heading_")) {
      current = undefined;
      const section = block.type === "heading_2" && sections.get(richText(block.heading_2).trim());
      if (section) {
        if (paragraphs.has(section) || block.has_children === true) ambiguous = true;
        current = [];
        paragraphs.set(section, current);
        inInstruction = true;
      }
    } else if (current) {
      if (block.type !== "paragraph" || block.has_children === true) ambiguous = true;
      else current.push(richText(block.paragraph));
      inInstruction = true;
    }
    observe?.(block, inInstruction);
  }
  const goal = paragraphs.get("goal")?.join("\n");
  const constraints = paragraphs.get("constraints")?.join("\n");
  const completion = paragraphs.get("completion")?.join("\n");
  if (!ambiguous && goal?.trim() && constraints?.trim() && completion?.trim()) {
    return { goal, constraints, completion };
  }
}
