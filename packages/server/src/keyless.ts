/**
 * Keyless mode's building blocks (pontive-spec 47 §5.1, §6.2, §7.2): creating
 * an unclaimed development instance with no Pontive account, keeping what the
 * app needs on the developer's machine, and minting claim links.
 *
 * `createServerAuth` uses them when it runs in development with no issuer, and
 * the `pontive` CLI imports them from `@pontive/server/keyless`, so the
 * dev server and the CLI write the same files the same way:
 *
 * - `.env.local`: the §6.1 variables, **appended**; a `PONTIVE_*` line already
 *   there is never overwritten.
 * - `.pontive/keyless.json`: `{ instance_id, issuer, app_id, claim_token,
 *   expires_at, region }`, the claim token being the instance's ownership.
 * - `.pontive/keyless.lock`: held while provisioning, so two dev workers never
 *   create two instances.
 * - `.gitignore`: lists `.env.local` and `.pontive/`.
 *
 * Secrets are never logged: the console message names the instance, its region
 * and its deletion date, nothing else.
 *
 * The Node built-ins are reached through `process.getBuiltinModule` (Node
 * 20.16+, 22.3+), not imported: this module is part of the server entry, which
 * edge runtimes load too, and there it must load without a file system.
 */

/** Where the provisioning routes live when `PONTIVE_API_URL` does not say. */
export const DEFAULT_API_URL = "https://api.pontive.com";
/** The directory keyless mode keeps its files in, under the project root. */
export const KEYLESS_DIR = ".pontive";
/** The instance's record, under the project root. */
export const KEYLESS_FILE = ".pontive/keyless.json";
/** The provisioning lock, under the project root. */
export const KEYLESS_LOCK = ".pontive/keyless.lock";
/** The env file keyless mode appends to, under the project root. */
export const ENV_FILE = ".env.local";
/** What `.gitignore` must list. */
export const GITIGNORE_ENTRIES = [".env.local", ".pontive/"] as const;
/** The docs page on unclaimed instances. */
export const UNCLAIMED_DOCS_URL = "https://www.pontive.com/docs/unclaimed-instances";

// ---------------------------------------------------------------------------
// The API (platform-management-api, spec 47 §5.1, §7.2)
// ---------------------------------------------------------------------------

/** `POST /v1/unclaimed-instances`'s body. Every field is optional. */
export interface CreateUnclaimedInstanceRequest {
  name?: string;
  /** `us`, `eu`, `au`; default: the region nearest the caller. */
  region?: string;
  tenancy_mode?: "b2c" | "b2b";
  app?: {
    type?: "web" | "spa" | "native";
    /** Loopback only. Without a port, any port matches on a sandbox instance. */
    redirect_uris?: string[];
  };
  /** A public JWK (`EC` P-256 or `OKP` X25519): the secrets come back as a JWE in `encrypted_secrets`. */
  encryption_key?: Record<string, unknown>;
  /** The tool, its version and, when detected, the agent: metrics and abuse signals only. */
  client?: { name: string; version: string; agent?: string };
}

/** `POST /v1/unclaimed-instances`'s `201`. */
export interface UnclaimedInstance {
  object: "unclaimed_instance";
  instance_id: string;
  project_id: string;
  name: string;
  region: string;
  environment: string;
  tenancy_mode: string;
  issuer: string;
  app_id: string;
  /** A `web` app's client secret; absent with `encryption_key`. */
  client_secret?: string;
  /** The `keyless` developer secret key; absent with `encryption_key`. */
  secret_key?: string;
  secret_key_id: string;
  /** Returned once; absent with `encryption_key`. */
  claim_token?: string;
  /** With `encryption_key`: a compact JWE of `{ client_secret, secret_key, claim_token }`. */
  encrypted_secrets?: string;
  expires_at: string;
  limits_url?: string;
}

/** `GET /v1/unclaimed-instances/{instance_id}` with the claim token. */
export interface UnclaimedInstanceStatus {
  object: "unclaimed_instance";
  instance_id: string;
  status: "unclaimed" | "claimed";
  claimed_at: string | null;
  expires_at?: string;
  [field: string]: unknown;
}

/** `POST /v1/unclaimed-instances/{instance_id}/claim-links`'s `201`. */
export interface ClaimLink {
  object: "claim_link";
  /** `https://app.pontive.com/claim/{instance_id}#code=…`: single use, one hour. */
  url: string;
  expires_at: string;
}

/** A refusal from the Pontive API, in its standard envelope. */
export class PontiveApiError extends Error {
  readonly status: number;
  /** The envelope's `code` (`unclaimed_instance_limit`, `instance_claimed` …), when it had one. */
  readonly code: string | undefined;
  /** Seconds, from `Retry-After`, when the API sent one. */
  readonly retryAfter: number | undefined;

  constructor(status: number, code: string | undefined, message: string, retryAfter?: number) {
    super(message);
    this.name = "PontiveApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export interface ApiOptions {
  /** Default `PONTIVE_API_URL`, else `https://api.pontive.com`. */
  apiUrl?: string;
  /** Default the global `fetch`. */
  fetch?: typeof fetch;
}

function apiBase(options: ApiOptions): string {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return (options.apiUrl || env?.PONTIVE_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
}

async function apiError(response: Response): Promise<PontiveApiError> {
  let code: string | undefined;
  let message = `HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown }; code?: unknown; message?: unknown };
    const envelope = body?.error ?? body;
    if (typeof envelope?.code === "string") code = envelope.code;
    if (typeof envelope?.message === "string") message = envelope.message;
  } catch {
    // Not JSON: the status says enough.
  }
  const retry = Number(response.headers.get("retry-after"));
  return new PontiveApiError(response.status, code, message, Number.isFinite(retry) && retry > 0 ? retry : undefined);
}

/** A status worth one retry with the same idempotency key: the request may not have reached the API. */
const retryable = (status: number) => status === 500 || status === 502 || status === 504;

/**
 * `POST /v1/unclaimed-instances` (unauthenticated). Sends `X-Idempotency-Key`
 * (generated when not given) and retries once, with the same key, on a
 * network failure or a 500, 502 or 504: a retry within 24 hours returns the
 * same instance and counts once against the caller's limit.
 */
export async function createUnclaimedInstance(
  body: CreateUnclaimedInstanceRequest,
  options: ApiOptions & { idempotencyKey?: string } = {},
): Promise<UnclaimedInstance> {
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const key = options.idempotencyKey ?? crypto.randomUUID();
  const send = () =>
    fetchImpl(`${apiBase(options)}/v1/unclaimed-instances`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-idempotency-key": key },
      body: JSON.stringify(body),
    });

  let response: Response;
  try {
    response = await send();
    if (retryable(response.status)) response = await send();
  } catch {
    response = await send();
  }
  if (response.status !== 201 && response.status !== 200) throw await apiError(response);
  return (await response.json()) as UnclaimedInstance;
}

/** `POST /v1/unclaimed-instances/{instance_id}/claim-links`, with the claim token in `X-Pontive-Claim-Token`. */
export async function createClaimLink(instanceId: string, claimToken: string, options: ApiOptions = {}): Promise<ClaimLink> {
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const response = await fetchImpl(`${apiBase(options)}/v1/unclaimed-instances/${encodeURIComponent(instanceId)}/claim-links`, {
    method: "POST",
    headers: { accept: "application/json", "x-pontive-claim-token": claimToken },
  });
  if (response.status !== 201 && response.status !== 200) throw await apiError(response);
  return (await response.json()) as ClaimLink;
}

/** `GET /v1/unclaimed-instances/{instance_id}` with the claim token: its status, for polling. */
export async function getUnclaimedInstance(
  instanceId: string,
  claimToken: string,
  options: ApiOptions = {},
): Promise<UnclaimedInstanceStatus> {
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const response = await fetchImpl(`${apiBase(options)}/v1/unclaimed-instances/${encodeURIComponent(instanceId)}`, {
    method: "GET",
    headers: { accept: "application/json", "x-pontive-claim-token": claimToken },
  });
  if (!response.ok) throw await apiError(response);
  return (await response.json()) as UnclaimedInstanceStatus;
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

/** `.pontive/keyless.json`. `claim_token` is gone once the instance is claimed (`pontive claim` removes it). */
export interface KeylessRecord {
  instance_id: string;
  issuer: string;
  app_id: string;
  claim_token?: string;
  expires_at: string;
  region: string;
}

/** Keyless mode needs a file system: thrown in a runtime without one (an edge runtime). */
export class KeylessUnavailableError extends Error {
  constructor(message = "keyless mode needs Node.js 20.16 or later (process.getBuiltinModule); this runtime has no file system") {
    super(`@pontive/server: ${message}`);
    this.name = "KeylessUnavailableError";
  }
}

/** The unclaimed instance this project uses has expired (Pontive deleted it) or was claimed away. */
export class KeylessInstanceGoneError extends Error {
  readonly record: KeylessRecord;

  constructor(record: KeylessRecord, message: string) {
    super(message);
    this.name = "KeylessInstanceGoneError";
    this.record = record;
  }
}

type Fs = typeof import("node:fs/promises");
type Path = typeof import("node:path");

interface NodeApis {
  fs: Fs;
  path: Path;
}

/** `fs/promises` and `path`, or KeylessUnavailableError. */
export function nodeApis(): NodeApis {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule !== "function") throw new KeylessUnavailableError();
  const fs = proc.getBuiltinModule("node:fs/promises") as Fs | undefined;
  const path = proc.getBuiltinModule("node:path") as Path | undefined;
  if (!fs || !path) throw new KeylessUnavailableError();
  return { fs, path };
}

const isMissing = (err: unknown) => (err as { code?: string } | null)?.code === "ENOENT";

/** The project's `.pontive/keyless.json`, or null when there is none. Throws on a file that is not a record. */
export async function readKeylessRecord(dir: string): Promise<KeylessRecord | null> {
  const { fs, path } = nodeApis();
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, KEYLESS_FILE), "utf8");
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  const record = JSON.parse(text) as Partial<KeylessRecord>;
  for (const field of ["instance_id", "issuer", "app_id", "expires_at"] as const) {
    if (typeof record[field] !== "string" || !record[field]) {
      throw new Error(`@pontive/server: ${KEYLESS_FILE} has no ${field}; run \`npx pontive init --reset\``);
    }
  }
  return record as KeylessRecord;
}

/** Writes `.pontive/keyless.json` (owner-only: it holds the claim token). */
export async function writeKeylessRecord(dir: string, record: KeylessRecord): Promise<void> {
  const { fs, path } = nodeApis();
  await fs.mkdir(path.join(dir, KEYLESS_DIR), { recursive: true });
  const file = path.join(dir, KEYLESS_FILE);
  const record_: KeylessRecord = {
    instance_id: record.instance_id,
    issuer: record.issuer,
    app_id: record.app_id,
    ...(record.claim_token ? { claim_token: record.claim_token } : {}),
    expires_at: record.expires_at,
    region: record.region,
  };
  await fs.writeFile(file, `${JSON.stringify(record_, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
}

/** Whether the record's instance is past its deletion date. */
export function keylessExpired(record: KeylessRecord, now = Date.now()): boolean {
  const at = Date.parse(record.expires_at);
  return Number.isNaN(at) || at <= now;
}

/** The `KEY=value` lines of an env file (`export `, quotes and comments handled), or an empty map. */
export function parseEnvFile(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    const quote = value[0];
    const close = quote === '"' || quote === "'" ? value.indexOf(quote, 1) : -1;
    if (close > 0) value = value.slice(1, close);
    else value = value.replace(/\s+#.*$/, "");
    vars.set(m[1]!, value);
  }
  return vars;
}

/** The project's `.env.local` (or `file`, the env file its framework loads), parsed; empty when there is none. */
export async function readEnvLocal(dir: string, file: string = ENV_FILE): Promise<Map<string, string>> {
  const { fs, path } = nodeApis();
  try {
    return parseEnvFile(await fs.readFile(path.join(dir, file), "utf8"));
  } catch (err) {
    if (isMissing(err)) return new Map();
    throw err;
  }
}

/**
 * Appends variables to `.env.local` (or `options.file`, the env file the
 * project's framework loads: Nuxt's `.env`), creating it when missing. A
 * variable the file already sets is never overwritten: it is reported in
 * `skipped`.
 */
export async function appendEnvLocal(
  dir: string,
  vars: Readonly<Record<string, string | undefined>>,
  options: { comment?: string; file?: string } = {},
): Promise<{ written: string[]; skipped: string[] }> {
  const { fs, path } = nodeApis();
  const file = path.join(dir, options.file ?? ENV_FILE);
  let existing = "";
  try {
    existing = await fs.readFile(file, "utf8");
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  const present = parseEnvFile(existing);
  const written: string[] = [];
  const skipped: string[] = [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) continue;
    if (present.has(key)) {
      skipped.push(key);
      continue;
    }
    lines.push(`${key}=${value}`);
    written.push(key);
  }
  if (lines.length > 0) {
    const lead = existing && !existing.endsWith("\n") ? "\n" : "";
    const sep = existing.trim() ? "\n" : "";
    const comment = options.comment ? `# ${options.comment}\n` : "";
    await fs.appendFile(file, `${lead}${sep}${comment}${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  }
  return { written, skipped };
}

/** Whether a `.gitignore` line already keeps `entry` out (the exact entry, or a common equivalent). */
function ignores(lines: string[], entry: string): boolean {
  const bare = entry.replace(/\/$/, "");
  const forms =
    entry === ".env.local"
      ? [".env.local", "/.env.local", ".env*.local", "/.env*.local", ".env*", "/.env*", "*.local"]
      : entry === ".env"
        ? [".env", "/.env", ".env*", "/.env*"]
        : [bare, `/${bare}`, `${bare}/`, `/${bare}/`, `${bare}/*`, `/${bare}/*`];
  return lines.some(line => forms.includes(line.trim()));
}

/** Makes sure `.gitignore` lists `.env.local` and `.pontive/`, creating it when missing. Returns what it added. */
export async function ensureGitignore(dir: string, entries: readonly string[] = GITIGNORE_ENTRIES): Promise<string[]> {
  const { fs, path } = nodeApis();
  const file = path.join(dir, ".gitignore");
  let text = "";
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  const lines = text.split(/\r?\n/);
  const missing = entries.filter(entry => !ignores(lines, entry));
  if (missing.length > 0) {
    const lead = text && !text.endsWith("\n") ? "\n" : "";
    await fs.appendFile(file, `${lead}${text.trim() ? "\n" : ""}# Pontive keyless mode: secrets and the claim token\n${missing.join("\n")}\n`, "utf8");
  }
  return missing;
}

/** 32 random bytes, base64url: a `PONTIVE_SESSION_SECRET` (43 characters), generated locally, never by Pontive. */
export function generateSessionSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface LockOptions {
  /** Give up waiting for another holder after this long. Default 60 s. */
  timeoutMs?: number;
  /** A lock older than this is a crashed holder's, and is taken over. Default 2 minutes. */
  staleMs?: number;
  /** How often to look again while another process holds it. Default 200 ms. */
  pollMs?: number;
}

/**
 * Runs `fn` holding `.pontive/keyless.lock`, created exclusively (`wx`), so
 * two processes (two dev workers, the dev server and the CLI) never provision
 * at once. A waiter re-reads `keyless.json` inside `fn` and finds the other's
 * instance. A lock left by a crashed process is taken over after `staleMs`.
 */
export async function withKeylessLock<T>(dir: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const { fs, path } = nodeApis();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const staleMs = options.staleMs ?? 120_000;
  const pollMs = options.pollMs ?? 200;
  await fs.mkdir(path.join(dir, KEYLESS_DIR), { recursive: true });
  const lock = path.join(dir, KEYLESS_LOCK);
  const started = Date.now();

  for (;;) {
    try {
      const handle = await fs.open(lock, "wx");
      try {
        const pid = (globalThis as { process?: { pid?: number } }).process?.pid;
        await handle.writeFile(JSON.stringify({ pid, created_at: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > staleMs) {
        await fs.rm(lock, { force: true });
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`@pontive/server: ${KEYLESS_LOCK} is held by another process; remove it if nothing is provisioning`);
      }
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lock, { force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Provisioning, end to end
// ---------------------------------------------------------------------------

/** The §6.1 variables for a provisioned instance (only those it has). */
export function envVarsFor(instance: UnclaimedInstance, sessionSecret: string): Record<string, string | undefined> {
  return {
    PONTIVE_ISSUER: instance.issuer,
    PONTIVE_CLIENT_ID: instance.app_id,
    PONTIVE_CLIENT_SECRET: instance.client_secret,
    PONTIVE_SESSION_SECRET: sessionSecret,
    PONTIVE_SECRET_KEY: instance.secret_key,
    PONTIVE_INSTANCE_ID: instance.instance_id,
  };
}

/** The default redirect URIs for a dev server's callback route: port-less loopback, which matches any port (decision E5). */
export function loopbackCallbacks(basePath = "/api/auth"): string[] {
  const route = `${basePath.replace(/\/+$/, "")}/callback`;
  return [`http://localhost${route}`, `http://127.0.0.1${route}`];
}

export interface ProvisionOptions extends ApiOptions {
  /** The project root. */
  dir: string;
  /** Sent as `app.redirect_uris` (loopback only). */
  redirectUris: string[];
  /** Sent as `client`. */
  client: { name: string; version: string; agent?: string };
  /** Default `PONTIVE_REGION`, else the API picks the region nearest the caller. */
  region?: string;
  /** The project's name. */
  name?: string;
  app?: CreateUnclaimedInstanceRequest["app"];
  tenancyMode?: "b2c" | "b2b";
  lock?: LockOptions;
}

export interface KeylessInstance {
  record: KeylessRecord;
  /** The §6.1 values: what was just written, or what `.env.local` and the environment hold for a reused instance. */
  env: Record<string, string | undefined>;
  /** Created by this call (false: an existing `keyless.json` was reused). */
  created: boolean;
}

async function reuse(dir: string, record: KeylessRecord): Promise<KeylessInstance> {
  const local = await readEnvLocal(dir);
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const pick = (key: string) => env[key]?.trim() || local.get(key) || undefined;
  return {
    record,
    created: false,
    env: {
      PONTIVE_ISSUER: record.issuer,
      PONTIVE_CLIENT_ID: record.app_id,
      PONTIVE_CLIENT_SECRET: pick("PONTIVE_CLIENT_SECRET"),
      PONTIVE_SESSION_SECRET: pick("PONTIVE_SESSION_SECRET"),
      PONTIVE_SECRET_KEY: pick("PONTIVE_SECRET_KEY"),
      PONTIVE_INSTANCE_ID: record.instance_id,
    },
  };
}

/** The message for an instance that is no longer there, and what to do. */
export function goneMessage(record: KeylessRecord, why: "expired" | "refused"): string {
  const what =
    why === "expired"
      ? `expired on ${record.expires_at} and Pontive deleted it, with its users`
      : "refused its credentials (401): it expired, or was claimed and its keys rotated";
  return (
    `@pontive/server: the unclaimed Pontive instance in ${KEYLESS_FILE} (${record.instance_id}) ${what}. ` +
    "Pontive does not create a new one over it, since the new one would have none of its users. " +
    "Run `npx pontive init --reset` to create another, or set PONTIVE_ISSUER for an instance of your own."
  );
}

/**
 * The project's unclaimed instance: `keyless.json`'s when it is there and not
 * expired; otherwise created now, under the lock, and written to `.env.local`
 * (appended), `keyless.json` and `.gitignore`.
 *
 * An expired `keyless.json` throws `KeylessInstanceGoneError`: never a second
 * instance silently over the first. Pass `reset: true` (`pontive init
 * --reset`) to replace it.
 */
export async function ensureKeylessInstance(options: ProvisionOptions & { reset?: boolean }): Promise<KeylessInstance> {
  const existing = options.reset ? null : await readKeylessRecord(options.dir);
  if (existing) {
    if (keylessExpired(existing)) throw new KeylessInstanceGoneError(existing, goneMessage(existing, "expired"));
    return reuse(options.dir, existing);
  }

  return withKeylessLock(
    options.dir,
    async () => {
      // Another process may have provisioned while this one waited.
      const now = options.reset ? null : await readKeylessRecord(options.dir);
      if (now) {
        if (keylessExpired(now)) throw new KeylessInstanceGoneError(now, goneMessage(now, "expired"));
        return reuse(options.dir, now);
      }

      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
      const region = options.region || env.PONTIVE_REGION?.trim() || undefined;
      const instance = await createUnclaimedInstance(
        {
          ...(options.name ? { name: options.name } : {}),
          ...(region ? { region } : {}),
          ...(options.tenancyMode ? { tenancy_mode: options.tenancyMode } : {}),
          app: { type: "web", ...options.app, redirect_uris: options.app?.redirect_uris ?? options.redirectUris },
          client: options.client,
        },
        options,
      );
      if (!instance.claim_token) {
        throw new Error("@pontive/server: the unclaimed instance came back without a claim token");
      }

      const local = await readEnvLocal(options.dir);
      const sessionSecret = env.PONTIVE_SESSION_SECRET?.trim() || local.get("PONTIVE_SESSION_SECRET") || generateSessionSecret();
      const vars = envVarsFor(instance, sessionSecret);

      // .gitignore first, so the secrets are never committable, even for a moment.
      await ensureGitignore(options.dir);
      await appendEnvLocal(options.dir, vars, {
        comment: `Pontive: unclaimed development instance ${instance.instance_id}, deleted ${instance.expires_at} unless claimed`,
      });
      const record: KeylessRecord = {
        instance_id: instance.instance_id,
        issuer: instance.issuer,
        app_id: instance.app_id,
        claim_token: instance.claim_token,
        expires_at: instance.expires_at,
        region: instance.region,
      };
      await writeKeylessRecord(options.dir, record);

      return { record, env: vars, created: true };
    },
    options.lock,
  );
}

/**
 * Mints a claim link for the project's unclaimed instance with the claim
 * token in `keyless.json`. The token itself never leaves the machine.
 */
export async function claimLinkFor(record: KeylessRecord, options: ApiOptions = {}): Promise<ClaimLink> {
  if (!record.claim_token) {
    throw new PontiveApiError(409, "instance_claimed", "this instance was claimed; its claim token is gone");
  }
  return createClaimLink(record.instance_id, record.claim_token, options);
}

/** The deletion date, for people: `Wed, 9 Dec 2026`. */
function humanDate(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** The one boxed console message (no secrets): the instance is unclaimed, when it is deleted, and how to claim it. */
export function keylessMessage(record: KeylessRecord, options: { created?: boolean } = {}): string {
  const lines = [
    options.created ? "Pontive: created an unclaimed development instance" : "Pontive: using an unclaimed development instance",
    "",
    `Instance   ${record.instance_id} (${record.region})`,
    `Deleted    ${humanDate(record.expires_at)}, with its users, unless claimed`,
    "Claim it   npx pontive claim, or Claim it in the app's banner",
    `Settings   ${ENV_FILE} and ${KEYLESS_FILE} (both gitignored)`,
    `More       ${UNCLAIMED_DOCS_URL}`,
  ];
  const width = Math.max(...lines.map(l => l.length));
  const bar = "─".repeat(width + 2);
  return [`┌${bar}┐`, ...lines.map(l => `│ ${l.padEnd(width)} │`), `└${bar}┘`].join("\n");
}
