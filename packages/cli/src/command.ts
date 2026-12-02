import type { ParseArgsConfig } from "node:util";
import type { Output } from "./output";

export type OptionsConfig = NonNullable<ParseArgsConfig["options"]>;
export type OptionValues = Record<string, string | boolean | (string | boolean)[] | undefined>;

/** Side effects, injected so tests can run every command without a network, a shell or a browser. */
export interface Runtime {
  fetch: typeof fetch;
  /** Runs a program, inheriting stdio in human mode and sending its output to stderr in agent mode. Resolves to its exit code. */
  exec(command: string, args: string[], options: { cwd: string }): Promise<number>;
  /** Opens a URL in the browser. False when there is none to open. */
  openUrl(url: string): Promise<boolean>;
  /** Asks a yes/no question on the terminal. Only called in human mode with an interactive stdin. */
  ask(question: string): Promise<boolean>;
  /** Whether stdin is an interactive terminal. */
  interactive: boolean;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  now(): Date;
}

export interface Context extends Runtime {
  /** The project directory every command works in. */
  cwd: string;
  env: Record<string, string | undefined>;
  out: Output;
  /** Agent mode: no prompts, one JSON object on stdout (spec 47 §6.4). */
  agentMode: boolean;
  /** The coding agent running the CLI, when detected: `claude-code`, `cursor`, `codex`, `gemini-cli`. */
  agent?: string;
  /** `--yes`: confirmations are answered yes, and agent mode may write outside its own files. */
  yes: boolean;
  /** The command's own parsed options. */
  values: OptionValues;
  positionals: string[];
  /** Aborted on Ctrl-C. */
  signal: AbortSignal;
  /** This CLI's version. */
  version: string;
}

/** What a command produced. */
export interface CommandResult {
  /** Default 0. */
  exitCode?: number;
  /** The JSON result's fields in agent mode (beside `ok` and `command`). Never a secret. */
  data: Record<string, unknown>;
  /** The result for people, one line each. */
  human: string[];
}

/**
 * A command. Each lives in its own module under `src/commands/` and exports
 * `command`; the router finds them there, so adding one touches no other file.
 */
export interface Command {
  name: string;
  /** One line, for `pontive --help`. */
  summary: string;
  /** The command's own help text, after its usage line. */
  help: string;
  /** Its options, in `node:util` `parseArgs` form. The global ones (`--json`, `--yes`, `--cwd`, `--help`) are added. */
  options?: OptionsConfig;
  /** Whether it takes positional arguments. Default no. */
  allowPositionals?: boolean;
  run(ctx: Context): Promise<CommandResult>;
}

/**
 * Asks to go ahead. `--yes` answers yes; agent mode and a non-interactive
 * stdin never prompt, so they answer no and the caller reports the
 * cancellation with a hint to pass `--yes`.
 */
export async function confirm(ctx: Context, question: string): Promise<boolean> {
  if (ctx.yes) return true;
  if (ctx.agentMode || !ctx.interactive) return false;

  return ctx.ask(question);
}
