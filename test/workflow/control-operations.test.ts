import { describe, expect, it } from "vitest";
import { generateControlOperations } from "../../scripts/generate-control-operations.js";
import { CONTROL_OPERATIONS } from "../../src/workflow/control/operations.js";

const table = [
  "| `op` | `v` | Target | What the daemon does | Destructive |",
  "|---|---|---|---|---|",
  "| `work.cancel` | 1 | `workId` | Cancel a work | no |",
  "| `project.purge` | 1 | project | Delete after approval | **yes** |",
].join("\n");

describe("control operation table", () => {
  it("generates typed entries and discards prose", async () => {
    const emitted = await generateControlOperations(table.replaceAll("\n", "\r\n"));
    expect(emitted).toContain('op: "work.cancel"');
    expect(emitted).toContain('target: "workId"');
    expect(emitted).toContain("destructive: false");
    expect(emitted).toContain("destructive: true");
    expect(emitted).not.toContain("Delete after approval");
    expect(emitted).not.toContain("task.cancel");
  });
  it.each([
    "",
    table.split("\n").slice(0, 2).join("\n"),
    table.replace("Target", "Other"),
    table.replace("---|", "-!|"),
    table.replace("project.purge", "work.cancel"),
    table.replace("work.cancel", "../work.cancel"),
    table.replace(" | 1 |", " | 2 |"),
    table.replace("workId", "unknown"),
    table.replace("no |", "maybe |"),
    table.replace("**yes**", "yes"),
    table.replace("Cancel a work", ""),
    table + "\ntruncated row",
    table.replace(" | project |", " | project | x |"),
  ])("rejects ambiguous source row %#", async (bad) => {
    await expect(generateControlOperations(bad)).rejects.toThrow();
  });
  it("exposes only frozen metadata for registered operations", () => {
    expect(CONTROL_OPERATIONS).toHaveLength(12);
    expect(new Set(CONTROL_OPERATIONS.map((x) => x.op)).size).toBe(12);
    expect(CONTROL_OPERATIONS.every((x) => Object.isFrozen(x) && x.v === 1)).toBe(true);
    expect(Object.isFrozen(CONTROL_OPERATIONS)).toBe(true);
    expect(CONTROL_OPERATIONS.filter((x) => x.destructive).map((x) => x.op)).toEqual([
      "project.purge",
    ]);
  });
});
