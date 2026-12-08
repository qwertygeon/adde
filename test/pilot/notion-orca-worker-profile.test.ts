import { describe, expect, it, vi } from "vitest";
import { notionOrcaWorkerProfileCommand } from "../../scripts/notion-orca-worker-profile.js";
import { buildNotionOrcaWorkerCodexArgs } from "../../src/pilot/notion-orca/codex-profile.js";

const invalidInput = "Invalid Notion-Orca worker profile input.";

async function* inputChunks(...parts: string[]): AsyncIterable<Buffer> {
  for (const part of parts) yield Buffer.from(part);
}

describe("Notion-Orca idle Codex profile", () => {
  it("reproduces the idle argv with sorted and deduplicated server overrides", () => {
    expect(buildNotionOrcaWorkerCodexArgs(["z9", "codex_tui", "_local", "A-test", "z9"])).toEqual([
      "-a",
      "never",
      "-c",
      'default_permissions="adde_trial"',
      "-c",
      'permissions.adde_trial={filesystem={":minimal"="read",":workspace_roots"="read"},network={enabled=false}}',
      "-c",
      'web_search="disabled"',
      "-c",
      'shell_environment_policy.inherit="none"',
      "-c",
      "project_doc_max_bytes=0",
      "--disable",
      "tui_workspace",
      "-c",
      'mcp_servers.A-test={url="http://127.0.0.1:1/mcp",enabled=false}',
      "-c",
      'mcp_servers._local={url="http://127.0.0.1:1/mcp",enabled=false}',
      "-c",
      'mcp_servers.codex_tui={url="http://127.0.0.1:1/mcp",enabled=false}',
      "-c",
      'mcp_servers.z9={url="http://127.0.0.1:1/mcp",enabled=false}',
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "remote_plugin",
      "--disable",
      "computer_use",
      "--disable",
      "image_generation",
      "--disable",
      "multi_agent",
      "--disable",
      "memories",
      "--disable",
      "hooks",
    ]);
  });

  it("always disables codex_tui and excludes previous inventories and workspace setup", () => {
    const prior = buildNotionOrcaWorkerCodexArgs(["unrelated"]);
    expect(prior).toContain('mcp_servers.unrelated={url="http://127.0.0.1:1/mcp",enabled=false}');
    prior.splice(0);

    const args = buildNotionOrcaWorkerCodexArgs([]);
    expect(args.slice(0, 2)).toEqual(["-a", "never"]);
    expect(args.slice(-2)).toEqual(["--disable", "hooks"]);
    expect(args.filter((arg) => arg.startsWith("mcp_servers."))).toEqual([
      'mcp_servers.codex_tui={url="http://127.0.0.1:1/mcp",enabled=false}',
    ]);
    expect(args).not.toContain("--cd");
    expect(args).not.toContain("env");
  });

  it("accepts the inventory and name length bounds", () => {
    expect(buildNotionOrcaWorkerCodexArgs(Array<string>(256).fill("a".repeat(128)))).toHaveLength(
      34,
    );
  });

  it.each([
    { names: null },
    { names: "fixture" },
    { names: { name: "fixture" } },
    { names: [{ name: "fixture" }] },
    { names: ["valid", 42] },
    { names: ["valid", ""] },
    { names: ["valid", "trailing\n"] },
    { names: ["valid", "a.b"] },
    { names: ["valid", "a={enabled=true}"] },
    { names: ["valid", "이름"] },
    { names: ["a".repeat(129)] },
    { names: Array<string>(257).fill("duplicate") },
  ])("fails closed for out-of-scope inventory %#", ({ names }) => {
    expect(() => buildNotionOrcaWorkerCodexArgs(names)).toThrow(
      /^Invalid MCP server inventory\.$/u,
    );
  });
});

describe("Notion-Orca worker profile command", () => {
  it("enables the single local tool only for the explicit attempt and disables inherited servers", async () => {
    const raw = {
      servers: ["personal"],
      directory: "/fixture/private",
      dispatchKey: "dsp_" + "a".repeat(32),
    };
    const write = vi.fn();
    expect(
      await notionOrcaWorkerProfileCommand(
        ["--scope-tool"],
        inputChunks(JSON.stringify(raw)),
        write,
      ),
    ).toBe(0);
    const args: string[] = JSON.parse(write.mock.calls[0]![0]);
    const servers = args.filter((a) => a.startsWith("mcp_servers."));
    const enabled = servers.filter((a) => a.includes("enabled=true"));
    expect(enabled).toHaveLength(1);
    for (const part of [
      'command="/usr/bin/env"',
      '"-i"',
      '"--permission"',
      'enabled_tools=["ask_trial_scope"]',
      "env_vars=[]",
      "scope-" + "a".repeat(32) + ".json",
    ])
      expect(enabled[0]).toContain(part);
    expect(servers).toContain('mcp_servers.personal={url="http://127.0.0.1:1/mcp",enabled=false}');
    expect(enabled[0]).not.toMatch(/allow-fs-write|allow-child-process|\.env/);
    expect(
      await notionOrcaWorkerProfileCommand(
        ["--scope-tool"],
        inputChunks(JSON.stringify({ ...raw, servers: ["adde_scope_aaaaaaaaaaaa"] })),
        write,
      ),
    ).toBe(2);
  });
  it("reads one JSON array across chunks and writes one JSON argv array", async () => {
    const write = vi.fn();
    expect(await notionOrcaWorkerProfileCommand([], inputChunks('["a', '","b"]\n'), write)).toBe(0);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify(buildNotionOrcaWorkerCodexArgs(["a", "b"])),
    );
  });

  it("shows help and rejects extra arguments without starting to read stdin", async () => {
    const input = { [Symbol.asyncIterator]: vi.fn() };
    const write = vi.fn();
    expect(await notionOrcaWorkerProfileCommand(["--help"], input, write)).toBe(0);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("stdin"));
    write.mockClear();

    expect(
      await notionOrcaWorkerProfileCommand(["--help", "private-cli-value"], input, write),
    ).toBe(2);
    expect(write).toHaveBeenCalledExactlyOnceWith(invalidInput, true);
    expect(input[Symbol.asyncIterator]).not.toHaveBeenCalled();
  });

  it.each([
    "",
    '["private-value"] ["second-value"]',
    '["private-value",]',
    '{"token":"private-token"}',
    '["valid","private.value"]',
  ])("emits only a fixed stderr message on invalid stdin %#", async (input) => {
    const write = vi.fn();
    expect(await notionOrcaWorkerProfileCommand([], inputChunks(input), write)).toBe(2);
    expect(write).toHaveBeenCalledExactlyOnceWith(invalidInput, true);
  });

  it("bounds stdin by bytes across chunks and stops reading when the limit is exceeded", async () => {
    const write = vi.fn();
    const limit = 64 * 1024;
    expect(
      await notionOrcaWorkerProfileCommand([], inputChunks("[]", " ".repeat(limit - 2)), write),
    ).toBe(0);
    write.mockClear();

    const readMore = vi.fn();
    const oversized = async function* () {
      yield Buffer.from("[]");
      yield Buffer.from(" ".repeat(limit - 1));
      readMore();
    };
    expect(await notionOrcaWorkerProfileCommand([], oversized(), write)).toBe(2);
    expect(readMore).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(invalidInput, true);
  });

  it("suppresses sensitive stream errors and emits no partial argv", async () => {
    const input = async function* () {
      yield Buffer.from('["valid"]');
      throw new Error("private stream context");
    };
    const write = vi.fn();
    expect(await notionOrcaWorkerProfileCommand([], input(), write)).toBe(2);
    expect(write).toHaveBeenCalledExactlyOnceWith(invalidInput, true);
  });
});
