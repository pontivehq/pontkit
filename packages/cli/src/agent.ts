/**
 * Agent mode (spec 47 §6.4): on when a coding agent or CI runs the CLI, or with
 * `--json`. No prompts, one JSON object on stdout, links printed rather than
 * opened, stable exit codes.
 */

/** Environment variables that name the agent running us, in the order checked. */
const AGENT_VARIABLES: ReadonlyArray<readonly [variable: string, agent: string]> = [
  ["CLAUDECODE", "claude-code"],
  ["CURSOR_AGENT", "cursor"],
  ["CODEX_SANDBOX", "codex"],
  ["GEMINI_CLI", "gemini-cli"],
];

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/** The coding agent running the CLI, when one says so. */
export function detectAgent(env: Record<string, string | undefined>): string | undefined {
  for (const [variable, agent] of AGENT_VARIABLES) {
    if (isSet(env[variable])) return agent;
  }

  return undefined;
}

export function isAgentMode(env: Record<string, string | undefined>, json: boolean): boolean {
  return json || detectAgent(env) !== undefined || isSet(env.CI);
}
