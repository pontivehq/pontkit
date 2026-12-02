/**
 * Where the CLI writes. Progress always goes to stderr, so that in agent mode
 * stdout carries exactly one JSON object and nothing else; the final result
 * goes to stdout, as JSON in agent mode and as lines of text otherwise.
 */
export interface Output {
  /** Progress for people. stderr. */
  info(message: string): void;
  /** A warning. stderr. */
  warn(message: string): void;
  /** The final result. stdout. Called once per run. */
  result(text: string): void;
}

export function streamOutput(stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): Output {
  return {
    info: (message) => void stderr.write(`${message}\n`),
    warn: (message) => void stderr.write(`warning: ${message}\n`),
    result: (text) => void stdout.write(text.endsWith("\n") ? text : `${text}\n`),
  };
}
