/**
 * What every exporter shares: its context, its statistics, the social provider
 * names each source uses mapped to Pontive's connection types, and loading
 * the heavy SDKs only when their exporter runs.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CliError } from "../../errors";
import type { Line, Summary } from "../format";
import type { ConnectionType, ExternalIdentity, ImportUser } from "../types";

export type Flags = Record<string, string | boolean | (string | boolean)[] | undefined>;

export interface ExportContext {
  env: Record<string, string | undefined>;
  flags: Flags;
  cwd: string;
  fetch: typeof fetch;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  info(message: string): void;
  warn(message: string): void;
  now(): Date;
  /** Loads an optional SDK (`pg`, `firebase-admin/auth`, …). Replaced in tests. */
  load(specifier: string, install: string): Promise<Record<string, unknown>>;
}

export interface Exporter {
  provider: string;
  /** The migration source's `source_type`. */
  sourceType: string;
  /** One line for `--help`: what it reads and the environment it needs. */
  summary: string;
  /** Writes users, then organizations, through `emit`. */
  run(ctx: ExportContext, emit: (line: Line) => Promise<void>, stats: ExportStats): Promise<void>;
}

/** Keys kept per reason in the export report. */
const KEYS_PER_REASON = 100;

export class ExportStats {
  users = 0;
  organizations = 0;
  members = 0;
  passwordUsersWithoutHash = 0;
  /** Users left out of the file, by reason (`email_required`, …). */
  readonly skippedUsers = new Map<string, { count: number; keys: string[] }>();
  /** Identities left out of the file, by `reason:provider`. */
  readonly skippedIdentities = new Map<string, number>();
  /** Users whose source had a TOTP factor that could not be exported: they enroll again. */
  totpNotExported = 0;
  readonly notes: string[] = [];

  skipUser(reason: string, key: string): void {
    const entry = this.skippedUsers.get(reason) ?? { count: 0, keys: [] };
    entry.count++;
    if (entry.keys.length < KEYS_PER_REASON) entry.keys.push(key);
    this.skippedUsers.set(reason, entry);
  }

  skipIdentity(reason: "not_portable" | "unsupported", provider: string): void {
    const id = `${reason}:${provider}`;
    this.skippedIdentities.set(id, (this.skippedIdentities.get(id) ?? 0) + 1);
  }

  summary(): Summary {
    return { users: this.users, organizations: this.organizations, password_users_without_hash: this.passwordUsersWithoutHash };
  }

  toJSON() {
    return {
      users: this.users,
      organizations: this.organizations,
      members: this.members,
      password_users_without_hash: this.passwordUsersWithoutHash,
      totp_not_exported: this.totpNotExported,
      skipped_users: Object.fromEntries(this.skippedUsers),
      skipped_identities: Object.fromEntries(this.skippedIdentities),
      notes: this.notes,
    };
  }
}

/**
 * A source's provider name as a Pontive connection type (spec 46 §8.2).
 *
 * `microsoft` and `entra` subjects are pairwise per app registration, so the
 * API refuses them (`identity_not_portable`) and a refused identity fails its
 * whole row. The exporters therefore leave them out of the file with a
 * warning: those users re-link by email at their first sign-in (§8.1). So
 * are providers Pontive has no portable connection type for (Facebook,
 * LinkedIn, Twitter, …).
 */
export function identity(
  stats: ExportStats,
  provider: string,
  type: ConnectionType | "not_portable" | undefined,
  providerUserId: unknown,
  email?: unknown,
): ExternalIdentity | undefined {
  if (type === undefined) {
    stats.skipIdentity("unsupported", provider);
    return undefined;
  }
  if (type === "not_portable" || type === "microsoft" || type === "entra") {
    stats.skipIdentity("not_portable", provider);
    return undefined;
  }
  if (providerUserId === undefined || providerUserId === null || providerUserId === "") return undefined;

  return {
    connection_type: type,
    // GitHub's id is a number in some sources' JSON.
    provider_user_id: String(providerUserId),
    ...(typeof email === "string" && email !== "" ? { email } : {}),
  };
}

/** `--external-id legacy` (default) sets `external_id` to the source's id; `none` leaves it unset. */
export function externalIdMode(flags: Flags): "legacy" | "none" {
  const value = flags["external-id"];
  if (value === undefined || value === "legacy") return "legacy";
  if (value === "none") return "none";
  throw new CliError("invalid_arguments", `--external-id is legacy or none; got "${String(value)}".`);
}

/** Drops undefined, null and empty-string fields, and empty objects and arrays. */
export function compact<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v as object).length === 0) continue;
    out[k] = v;
  }
  return out as T;
}

export function isoDate(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const date = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A user without an email is left out: Pontive requires one (spec 03). */
export function requireEmail(stats: ExportStats, user: ImportUser, key: string): boolean {
  if (user.email) return true;
  stats.skipUser("email_required", key);
  return false;
}

/**
 * Imports an optional SDK. Tried from the CLI's own install first (so
 * `npx -p pontive -p pg pontive …` works), then from the project directory
 * (a dependency the project already has).
 */
export async function loadOptional(cwd: string, specifier: string, install: string): Promise<Record<string, unknown>> {
  try {
    return (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  try {
    const resolved = createRequire(join(cwd, "package.json")).resolve(specifier);
    return (await import(/* @vite-ignore */ pathToFileURL(resolved).href)) as Record<string, unknown>;
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }

  throw new CliError(
    "dependency_missing",
    `This exporter needs ${install}, which pontive does not install by default. Run it with npx -p pontive -p ${install} pontive migrate …, or npm install --no-save ${install} in this directory.`,
    undefined,
    { install: `npm install --no-save ${install}` },
  );
}

function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

/** A CommonJS module imported from ESM keeps its exports on `default`. */
export function pick<T>(mod: Record<string, unknown>, name: string): T {
  const direct = mod[name];
  if (direct !== undefined) return direct as T;
  const fallback = object(mod.default)?.[name];
  if (fallback === undefined) throw new CliError("dependency_invalid", `The installed module does not export ${name}.`);
  return fallback as T;
}

export function requireEnv(ctx: ExportContext, names: string[], provider: string): string[] {
  const missing = names.filter((n) => !ctx.env[n]?.trim());
  if (missing.length > 0) {
    throw new CliError("provider_credentials_required", `The ${provider} exporter reads ${names.join(", ")} from the environment; ${missing.join(", ")} not set.`);
  }
  return names.map((n) => ctx.env[n]!.trim());
}

/**
 * A JSON call to a provider's REST API, retried on 429 (honouring
 * `Retry-After`) and on 5xx. The error names the call, never its credentials.
 */
export async function fetchJson<T>(ctx: ExportContext, url: string, init: RequestInit, what: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const response = await ctx.fetch(url, { ...init, signal: ctx.signal });
    if (response.ok) return (await response.json()) as T;

    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < 6) {
      const after = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(after) && after > 0 ? after * 1000 : Math.min(30_000, 1000 * 2 ** attempt);
      ctx.info(`${what} answered ${response.status}; retrying in ${Math.ceil(wait / 1000)}s.`);
      await ctx.sleep(wait, ctx.signal);
      continue;
    }

    let detail = "";
    try {
      const body = (await response.json()) as Record<string, unknown>;
      const message = body.message ?? body.error_description ?? object(body.errors)?.message ?? (Array.isArray(body.errors) ? object(body.errors[0])?.message : undefined) ?? body.error;
      if (typeof message === "string") detail = `: ${message}`;
    } catch {
      // Not JSON.
    }
    throw new CliError("provider_error", `${what} answered ${response.status}${detail}`, undefined, { status: response.status });
  }
}

export function flagString(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function flagStrings(flags: Flags, name: string): string[] {
  const value = flags[name];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string");
}
