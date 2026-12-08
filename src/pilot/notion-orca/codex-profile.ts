import { fileURLToPath } from "node:url";
import { scopePaths, type ScopeProfile } from "./trial-scope-channel.js";
import { scopeToolName } from "./trial-scope-mcp.mjs";
const maxMcpServers = 256;
const mcpServerName = /^[A-Za-z0-9_-]{1,128}$/u;
const permissionPolicy =
  'permissions.adde_trial={filesystem={":minimal"="read",":workspace_roots"="read"},network={enabled=false}}';
const disabledFeatures = [
  "apps",
  "plugins",
  "remote_plugin",
  "computer_use",
  "image_generation",
  "multi_agent",
  "memories",
  "hooks",
];

/** Build the idle trial worker's arguments from the controller's MCP inventory. */
export function buildNotionOrcaWorkerCodexArgs(mcpNames: unknown, scope?: ScopeProfile): string[] {
  if (!Array.isArray(mcpNames) || mcpNames.length > maxMcpServers) {
    throw new Error("Invalid MCP server inventory.");
  }

  const names = new Set(["codex_tui"]);
  for (const name of mcpNames) {
    if (typeof name !== "string" || !mcpServerName.test(name)) {
      throw new Error("Invalid MCP server inventory.");
    }
    names.add(name);
  }

  const args = [
    "-a",
    "never",
    "-c",
    'default_permissions="adde_trial"',
    "-c",
    permissionPolicy,
    "-c",
    'web_search="disabled"',
    "-c",
    'shell_environment_policy.inherit="none"',
    "-c",
    "project_doc_max_bytes=0",
    "--disable",
    "tui_workspace",
  ];
  for (const name of Array.from(names).sort()) {
    args.push("-c", `mcp_servers.${name}={url="http://127.0.0.1:1/mcp",enabled=false}`);
  }
  if (scope) {
    const { name, manifest } = scopePaths(scope);
    if (names.has(name)) throw Error("Scope server name collision.");
    const script = fileURLToPath(
      new URL(
        import.meta.url.endsWith(".ts") ? "./trial-scope-mcp.mts" : "./trial-scope-mcp.mjs",
        import.meta.url,
      ),
    );
    const command = [
      "-i",
      process.execPath,
      "--permission",
      "--allow-fs-read=" + script,
      "--allow-fs-read=" + manifest,
      script,
      manifest,
    ];
    args.push(
      "-c",
      `mcp_servers.${name}={command="/usr/bin/env",args=${JSON.stringify(command)},enabled=true,required=true,enabled_tools=[${JSON.stringify(scopeToolName)}],env_vars=[],tool_timeout_sec=3600}`,
    );
  }
  for (const feature of disabledFeatures) {
    args.push("--disable", feature);
  }
  return args;
}
