import {
  ENV_FILE,
  GITIGNORE_ENTRIES,
  KEYLESS_DIR,
  KEYLESS_FILE,
  KEYLESS_LOCK,
  appendEnvLocal,
  ensureGitignore,
  generateSessionSecret,
  keylessExpired,
  nodeApis,
  parseEnvFile,
  readEnvLocal,
  readKeylessRecord,
  withKeylessLock,
  writeKeylessRecord,
  type KeylessRecord,
  type LockOptions,
} from "@pontive/server/keyless";
import { CliError } from "../errors";

/**
 * The files keyless development keeps in a project (spec 47 §6.1, §6.2):
 * `.env.local`, `.pontive/keyless.json`, `.pontive/keyless.lock` and
 * `.gitignore`. One implementation, @pontive/server's, shared with pontkit's dev
 * server so both write the same files the same way; this module adds only the
 * CLI's error reporting and `init --reset`'s rewrite of the instance's lines.
 */

export { ENV_FILE, GITIGNORE_ENTRIES, KEYLESS_DIR, KEYLESS_FILE, KEYLESS_LOCK, ensureGitignore, generateSessionSecret, keylessExpired, readEnvLocal, writeKeylessRecord };
export type { KeylessRecord };

/** The variables of the environment contract (spec 47 §6.1). */
export const CONTRACT_VARIABLES = [
  "PONTIVE_ISSUER",
  "PONTIVE_CLIENT_ID",
  "PONTIVE_CLIENT_SECRET",
  "PONTIVE_SESSION_SECRET",
  "PONTIVE_SECRET_KEY",
  "PONTIVE_INSTANCE_ID",
] as const;

/** `.pontive/keyless.json`, or null when there is none; a file that is not a record is a CliError. */
export async function readKeyless(cwd: string): Promise<KeylessRecord | null> {
  try {
    return await readKeylessRecord(cwd);
  } catch (error) {
    throw new CliError(
      "invalid_keyless_file",
      error instanceof SyntaxError ? `${KEYLESS_FILE} is not valid JSON.` : error instanceof Error ? error.message : String(error),
    );
  }
}

/** Runs `fn` holding `.pontive/keyless.lock` (@pontive/server's lock: exclusive create, a crashed holder's taken over after 2 minutes). */
export async function withLock<T>(cwd: string, fn: () => Promise<T>, options: LockOptions = { timeoutMs: 30_000 }): Promise<T> {
  let inside = false;
  try {
    return await withKeylessLock(
      cwd,
      () => {
        inside = true;
        return fn();
      },
      options,
    );
  } catch (error) {
    if (inside || !(error instanceof Error && error.message.includes("held by another process"))) throw error;
    throw new CliError(
      "keyless_locked",
      `${KEYLESS_LOCK} is held by another process (a dev server provisioning?). Try again shortly, or remove the file if nothing is running.`,
    );
  }
}

export interface EnvWrite {
  /** Appended. */
  added: string[];
  /** Already there, left as they were. */
  kept: string[];
  /** Rewritten (only those named in `replace`). */
  replaced: string[];
}

/** Removes the lines that set `names` from the env file. Returns the names it removed. */
async function dropEnvLines(cwd: string, names: ReadonlySet<string>, envFile: string): Promise<string[]> {
  const { fs, path } = nodeApis();
  const file = path.join(cwd, envFile);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }

  const removed = new Set<string>();
  const kept = text.split(/\r?\n/).filter((line) => {
    const name = [...parseEnvFile(line).keys()][0];
    if (name !== undefined && names.has(name)) {
      removed.add(name);
      return false;
    }
    return true;
  });
  if (removed.size > 0) await fs.writeFile(file, kept.join("\n"), { encoding: "utf8", mode: 0o600 });

  return [...removed];
}

/**
 * Writes variables to `.env.local`, or `file` (the env file the framework
 * loads: Nuxt's `.env`), appending: a variable already there is kept as it
 * is, unless its name is in `replace` (`init --reset`, after confirmation),
 * whose old line is removed first.
 */
export async function writeEnv(
  cwd: string,
  vars: Readonly<Record<string, string | undefined>>,
  options: { replace?: ReadonlySet<string>; comment?: string; file?: string } = {},
): Promise<EnvWrite> {
  const file = options.file ?? ENV_FILE;
  const replace = new Set(Object.keys(vars).filter((name) => options.replace?.has(name) && vars[name] !== undefined));
  const removed = replace.size > 0 ? await dropEnvLines(cwd, replace, file) : [];
  const { written, skipped } = await appendEnvLocal(cwd, vars, { comment: options.comment, file });

  return {
    added: written.filter((name) => !removed.includes(name)),
    kept: skipped,
    replaced: written.filter((name) => removed.includes(name)),
  };
}
