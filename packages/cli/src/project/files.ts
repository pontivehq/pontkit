import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CliError } from "../errors";

/**
 * The files keyless development writes into a project (spec 47 §6.1, §6.2),
 * in the same formats pontkit's dev server reads and writes:
 *
 * - `.env.local`: the `PONTIVE_*` variables, appended; a line already there is never overwritten.
 * - `.pontive/keyless.json`: `{ instance_id, issuer, app_id, claim_token, expires_at, region }`.
 * - `.pontive/keyless.lock`: held while provisioning, so two processes never make two instances.
 *
 * Both secret-bearing files are made owner-only and listed in `.gitignore`.
 */

export const ENV_FILE = ".env.local";
export const PONTIVE_DIR = ".pontive";
export const KEYLESS_FILE = join(PONTIVE_DIR, "keyless.json");
export const LOCK_FILE = join(PONTIVE_DIR, "keyless.lock");

/** The variables of the environment contract (spec 47 §6.1). */
export const CONTRACT_VARIABLES = [
  "PONTIVE_ISSUER",
  "PONTIVE_CLIENT_ID",
  "PONTIVE_CLIENT_SECRET",
  "PONTIVE_SESSION_SECRET",
  "PONTIVE_SECRET_KEY",
  "PONTIVE_INSTANCE_ID",
] as const;

export interface KeylessFile {
  instance_id: string;
  issuer: string;
  app_id: string;
  /** The instance's ownership. Removed once the instance is claimed. */
  claim_token?: string;
  expires_at: string;
  region: string;
}

function writeAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, path);
}

function ensurePontiveDir(cwd: string): void {
  const dir = join(cwd, PONTIVE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Belt and braces beside the project's .gitignore entry: git skips the
  // directory's contents even where that entry is removed.
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
}

export function readKeyless(cwd: string): KeylessFile | null {
  const path = join(cwd, KEYLESS_FILE);
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new CliError("invalid_keyless_file", `${KEYLESS_FILE} is not valid JSON.`);
  }

  const k = parsed as Record<string, unknown>;
  for (const field of ["instance_id", "issuer", "app_id", "expires_at", "region"] as const) {
    if (typeof k?.[field] !== "string") throw new CliError("invalid_keyless_file", `${KEYLESS_FILE} has no ${field}.`);
  }

  return parsed as KeylessFile;
}

export function writeKeyless(cwd: string, keyless: KeylessFile): void {
  ensurePontiveDir(cwd);
  const ordered: KeylessFile = {
    instance_id: keyless.instance_id,
    issuer: keyless.issuer,
    app_id: keyless.app_id,
    ...(keyless.claim_token ? { claim_token: keyless.claim_token } : {}),
    expires_at: keyless.expires_at,
    region: keyless.region,
  };
  writeAtomic(join(cwd, KEYLESS_FILE), `${JSON.stringify(ordered, null, 2)}\n`);
}

export interface LockOptions {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** How long to wait for another holder. Default 30 s. */
  waitMs?: number;
  /** A lock older than this is a crashed holder's and is taken over. Default 2 minutes. */
  staleMs?: number;
}

/**
 * Runs `fn` holding `.pontive/keyless.lock`: an exclusively created file,
 * removed afterwards. A lock left by a crashed process is taken over once
 * stale.
 */
export async function withKeylessLock<T>(cwd: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  ensurePontiveDir(cwd);
  const path = join(cwd, LOCK_FILE);
  const waitMs = options.waitMs ?? 30_000;
  const staleMs = options.staleMs ?? 120_000;
  const step = 250;

  for (let waited = 0; ; waited += step) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString(), by: "pontive-cli" })}\n`);
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

      try {
        if (Date.now() - statSync(path).mtimeMs > staleMs) {
          unlinkSync(path);
          continue;
        }
      } catch {
        continue; // Released between the open and the stat.
      }

      if (waited >= waitMs) {
        throw new CliError(
          "keyless_locked",
          `${LOCK_FILE} is held by another process (a dev server provisioning?). Try again shortly, or remove the file if nothing is running.`,
        );
      }
      await options.sleep(step, options.signal);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  }
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) return value.slice(1, -1);
  return value.replace(/\s+#.*$/, "");
}

/** The variables in `.env.local`, by name. Empty when there is no file. */
export function readEnvFile(cwd: string): Map<string, string> {
  const path = join(cwd, ENV_FILE);
  const vars = new Map<string, string>();
  if (!existsSync(path)) return vars;

  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = ENV_LINE.exec(line);
    if (match && !vars.has(match[1])) vars.set(match[1], unquote(match[2]));
  }

  return vars;
}

export interface EnvWrite {
  /** Appended. */
  added: string[];
  /** Already there, left as they were. */
  kept: string[];
  /** Rewritten (only with `replace`). */
  replaced: string[];
}

function formatValue(value: string): string {
  return /^[A-Za-z0-9_\-.:/+=@]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Writes variables to `.env.local`. A variable already there is kept as it is,
 * unless its name is in `replace` (`init --reset`, after confirmation).
 */
export function writeEnv(cwd: string, entries: ReadonlyArray<readonly [string, string]>, replace: ReadonlySet<string> = new Set()): EnvWrite {
  const path = join(cwd, ENV_FILE);
  const original = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = original === "" ? [] : original.replace(/\r?\n$/, "").split(/\r?\n/);
  const result: EnvWrite = { added: [], kept: [], replaced: [] };
  const wanted = new Map(entries);

  for (let i = 0; i < lines.length; i++) {
    const match = ENV_LINE.exec(lines[i]);
    if (!match || !wanted.has(match[1])) continue;

    const name = match[1];
    if (replace.has(name) && !result.replaced.includes(name)) {
      lines[i] = `${name}=${formatValue(wanted.get(name)!)}`;
      result.replaced.push(name);
    } else if (!result.kept.includes(name) && !result.replaced.includes(name)) {
      result.kept.push(name);
    }
  }

  const missing = entries.filter(([name]) => !result.kept.includes(name) && !result.replaced.includes(name));
  if (missing.length > 0) {
    if (lines.length > 0 && lines.at(-1)!.trim() !== "") lines.push("");
    lines.push("# Pontive: written by pontive init. See https://docs.pontive.com/unclaimed-instances");
    for (const [name, value] of missing) {
      lines.push(`${name}=${formatValue(value)}`);
      result.added.push(name);
    }
  }

  if (result.added.length > 0 || result.replaced.length > 0) writeAtomic(path, `${lines.join("\n")}\n`);

  return result;
}

/** 32 random bytes, base64url: the local `PONTIVE_SESSION_SECRET`, never made by Pontive. */
export function sessionSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** A simple gitignore pattern as a regular expression, enough to tell whether `.env.local` or `.pontive/` is already covered. */
function patternMatches(pattern: string, path: string, isDir: boolean): boolean {
  let p = pattern.trim();
  if (p === "" || p.startsWith("#") || p.startsWith("!")) return false;
  if (p.endsWith("/")) {
    if (!isDir) return false;
    p = p.slice(0, -1);
  }
  p = p.replace(/^\//, "").replace(/^\*\*\//, "");
  if (p.includes("/")) return false;

  const regex = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
  return regex.test(path);
}

/** Makes sure `.gitignore` lists each entry (`name` for a file, `name/` for a directory). Returns those it added. */
export function ensureGitignore(cwd: string, entries: string[]): string[] {
  const path = join(cwd, ".gitignore");
  const original = existsSync(path) ? readFileSync(path, "utf8") : "";
  const patterns = original.split(/\r?\n/);
  const added: string[] = [];

  for (const entry of entries) {
    const isDir = entry.endsWith("/");
    const name = entry.replace(/\/$/, "");
    const exact = (p: string) => [name, `/${name}`, `${name}/`, `/${name}/`].includes(p.trim());
    if (patterns.some((p) => exact(p) || patternMatches(p, name, isDir))) continue;
    added.push(entry);
  }

  if (added.length > 0) {
    const prefix = original === "" || original.endsWith("\n") ? original : `${original}\n`;
    writeFileSync(path, `${prefix}${prefix === "" ? "" : "\n"}# Pontive: secrets for local development\n${added.join("\n")}\n`);
  }

  return added;
}
