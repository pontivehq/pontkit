import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { detectAgent, isAgentMode } from "./agent";
import type { Command, CommandResult, Context, OptionsConfig, Runtime } from "./command";
import { CliError } from "./errors";
import { ExitCode } from "./exit-codes";
import type { Output } from "./output";

/**
 * Every module under src/commands/ that exports a `command`. Found by glob, so
 * a new command is a new file and nothing else changes.
 */
const modules = import.meta.glob<{ command?: Command }>(["./commands/*.ts", "!./commands/*.test.ts"], { eager: true });

export const commands: ReadonlyMap<string, Command> = new Map(
  Object.values(modules)
    .map((m) => m.command)
    .filter((c): c is Command => c !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => [c.name, c]),
);

const GLOBAL_OPTIONS: OptionsConfig = {
  json: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
};

const GLOBAL_HELP = `Global options:
  --json        Agent mode: no prompts, one JSON object on stdout
  -y, --yes     Answer yes to confirmations; lets agent mode write outside its own files
  --cwd <dir>   The project directory (default: the current directory)
  -h, --help    Show help`;

function usage(version: string): string {
  const width = Math.max(0, ...[...commands.keys()].map((n) => n.length));
  const list = [...commands.values()].map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`).join("\n");

  return `pontive ${version}

Usage: pontive <command> [options]

Commands:
${list}

${GLOBAL_HELP}

Agent mode is on when CLAUDECODE, CURSOR_AGENT, CODEX_SANDBOX, GEMINI_CLI or CI is set.
Exit codes: 0 success, 1 error, 2 cancelled, 3 rate limited, 4 sign-in required,
5 the unclaimed instance expired or was claimed away.`;
}

export interface MainOptions {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  out: Output;
  /** Built once agent mode is known: a child's output goes to stderr in agent mode. */
  runtime: (agentMode: boolean) => Runtime;
  signal: AbortSignal;
  version: string;
}

/** Runs the CLI. Resolves to the process exit code; never throws. */
export async function main(options: MainOptions): Promise<number> {
  const { argv, env, out, version } = options;
  const name = argv[0];
  const wantsJson = argv.includes("--json");
  const agentMode = isAgentMode(env, wantsJson);

  const report = (commandName: string | undefined, error: unknown): number => {
    const err =
      error instanceof CliError
        ? error
        : options.signal.aborted
          ? new CliError("cancelled", "Cancelled.", ExitCode.Cancelled)
          : new CliError("internal_error", error instanceof Error ? error.message : String(error));

    if (agentMode) {
      out.result(JSON.stringify({ ok: false, command: commandName ?? null, error: { code: err.code, message: err.message }, ...err.extra }));
    } else {
      out.info(`error: ${err.message}`);
    }

    return err.exitCode;
  };

  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    out.result(usage(version));
    return ExitCode.Success;
  }
  if (name === "--version" || name === "-v") {
    out.result(agentMode ? JSON.stringify({ ok: true, command: "version", version }) : version);
    return ExitCode.Success;
  }

  const command = commands.get(name);
  if (!command) return report(undefined, new CliError("unknown_command", `Unknown command "${name}". Run pontive --help.`));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      options: { ...GLOBAL_OPTIONS, ...command.options },
      allowPositionals: command.allowPositionals ?? false,
      strict: true,
    });
  } catch (error) {
    return report(name, new CliError("invalid_arguments", error instanceof Error ? error.message : String(error)));
  }

  const { values, positionals } = parsed;
  if (values.help) {
    out.result(`Usage: pontive ${command.name} [options]\n\n${command.summary}\n\n${command.help}\n\n${GLOBAL_HELP}`);
    return ExitCode.Success;
  }

  const ctx: Context = {
    ...options.runtime(agentMode),
    cwd: resolve(options.cwd, typeof values.cwd === "string" ? values.cwd : "."),
    env,
    out,
    agentMode,
    agent: detectAgent(env),
    yes: values.yes === true,
    values,
    positionals,
    signal: options.signal,
    version,
  };

  let result: CommandResult;
  try {
    result = await command.run(ctx);
  } catch (error) {
    return report(name, error);
  }

  const exitCode = result.exitCode ?? ExitCode.Success;
  if (agentMode) {
    out.result(JSON.stringify({ ok: exitCode === ExitCode.Success, command: name, ...result.data }));
  } else {
    out.result(result.human.join("\n"));
  }

  return exitCode;
}
