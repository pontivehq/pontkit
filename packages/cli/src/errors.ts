import { ExitCode } from "./exit-codes";

/**
 * An error the CLI reports as itself: a stable `code`, a message for people,
 * the exit code agents branch on, and any extra fields for the JSON result
 * (`retry_after`, say). Nothing secret ever goes in any of them.
 */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly extra: Record<string, unknown>;

  constructor(code: string, message: string, exitCode: ExitCode = ExitCode.Error, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.extra = extra;
  }
}

/** The user declined, or agent mode needed `--yes` and did not have it. */
export function cancelled(message: string, extra: Record<string, unknown> = {}): CliError {
  return new CliError("cancelled", message, ExitCode.Cancelled, extra);
}
