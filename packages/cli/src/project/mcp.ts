import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureGitignore } from "./files";

/**
 * Connecting the coding agent to Pontive's hosted MCP server with the new
 * secret key (spec 47 §6.5). The key goes into the agent's project-level MCP
 * config, which `init` adds to .gitignore; a config file git already tracks
 * is never given a secret.
 */

export const MCP_AGENTS = ["claude-code", "cursor", "gemini-cli", "codex"] as const;
export type McpAgent = (typeof MCP_AGENTS)[number];

interface Target {
  file: string;
  /** The server entry for this agent's format. */
  entry: (url: string, secretKey: string) => Record<string, unknown>;
}

const TARGETS: Partial<Record<McpAgent, Target>> = {
  "claude-code": {
    file: ".mcp.json",
    entry: (url, key) => ({ type: "http", url, headers: { Authorization: `Bearer ${key}` } }),
  },
  cursor: {
    file: join(".cursor", "mcp.json"),
    entry: (url, key) => ({ url, headers: { Authorization: `Bearer ${key}` } }),
  },
  "gemini-cli": {
    file: join(".gemini", "settings.json"),
    entry: (url, key) => ({ httpUrl: url, headers: { Authorization: `Bearer ${key}` } }),
  },
};

/**
 * The hosted MCP server, one URL for every region: `https://mcp.<base>/mcp`,
 * the base taken from the API's host (`api.<base>`). A key from any region
 * works on it.
 */
export function mcpUrl(apiUrl: string, env: Record<string, string | undefined>): string {
  if (env.PONTIVE_MCP_URL) return env.PONTIVE_MCP_URL;

  let base = "pontive.com";
  try {
    const host = new URL(apiUrl).hostname;
    if (host.startsWith("api.")) base = host.slice("api.".length);
  } catch {
    // The default.
  }

  return `https://mcp.${base}/mcp`;
}

/** An agent whose project config is already here, for human mode, where no agent variable is set. */
export function agentFromProject(cwd: string): McpAgent | undefined {
  if (existsSync(join(cwd, ".mcp.json")) || existsSync(join(cwd, ".claude")) || existsSync(join(cwd, "CLAUDE.md"))) return "claude-code";
  if (existsSync(join(cwd, ".cursor"))) return "cursor";
  if (existsSync(join(cwd, ".gemini")) || existsSync(join(cwd, "GEMINI.md"))) return "gemini-cli";

  return undefined;
}

export function isMcpAgent(agent: string | undefined): agent is McpAgent {
  return (MCP_AGENTS as readonly string[]).includes(agent ?? "");
}

/** The config file `init` would write for an agent, or undefined when it does not write one (Codex keeps its config in the home directory). */
export function mcpConfigFile(agent: McpAgent): string | undefined {
  return TARGETS[agent]?.file;
}

/** How to connect by hand, with no secret in it. */
export function mcpManualStep(agent: McpAgent, url: string): string {
  if (agent === "codex") {
    return `Add to ~/.codex/config.toml: [mcp_servers.pontive] url = "${url}" bearer_token_env_var = "PONTIVE_SECRET_KEY", with PONTIVE_SECRET_KEY from .env.local exported.`;
  }
  return `Connect the Pontive MCP server at ${url} with the header Authorization: Bearer <PONTIVE_SECRET_KEY from .env.local>.`;
}

function tracked(cwd: string, file: string): boolean {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", file], { cwd, stdio: "ignore" });
  return result.status === 0;
}

export type McpWrite =
  | { written: true; agent: McpAgent; file: string; url: string; gitignore: string[] }
  | { written: false; agent: McpAgent; file?: string; url: string; reason: string; manual: string };

/** Adds (or replaces) the `pontive` server in the agent's project MCP config. */
export async function writeMcpConfig(cwd: string, agent: McpAgent, url: string, secretKey: string): Promise<McpWrite> {
  const target = TARGETS[agent];
  const manual = mcpManualStep(agent, url);
  if (!target) return { written: false, agent, url, reason: "no project-level config for this agent", manual };

  const path = join(cwd, target.file);
  if (tracked(cwd, target.file)) {
    return { written: false, agent, file: target.file, url, reason: `${target.file} is tracked by git, and a secret key must not be committed`, manual };
  }

  let config: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      config = parsed as Record<string, unknown>;
    } catch {
      return { written: false, agent, file: target.file, url, reason: `${target.file} is not a JSON object`, manual };
    }
  }

  const servers = (typeof config.mcpServers === "object" && config.mcpServers !== null ? config.mcpServers : {}) as Record<string, unknown>;
  config.mcpServers = { ...servers, pontive: target.entry(url, secretKey) };

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  return { written: true, agent, file: target.file, url, gitignore: await ensureGitignore(cwd, [target.file.split("\\").join("/")]) };
}
