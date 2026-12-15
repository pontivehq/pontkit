import { resolveConfig, type ResolvedConfig, type ServerAuthConfig } from "./config";
import { isDevelopment, keylessApplies, keylessTenancyMode, processEnv, withEnvFallback } from "./env";
import { createRuntimeConfigCache, RUNTIME_CONFIG_PATH, type RuntimeConfigCache } from "./runtime-config";
import {
  claimLinkFor,
  ENV_FILE,
  ensureKeylessInstance,
  goneMessage,
  KeylessInstanceGoneError,
  keylessMessage,
  KEYLESS_FILE,
  KeylessUnavailableError,
  loopbackCallbacks,
  PontiveApiError,
  readKeylessRecord,
  type KeylessInstance,
  type KeylessRecord,
} from "./keyless";
import {
  createCoreAuth,
  type CoreAuth,
  type ProviderProps,
  type ProviderSession,
  type RefreshOutcome,
  type ServerAuth,
  type Session,
} from "./server-auth";

declare const __PONTIVE_SERVER_VERSION__: string;

/** This package's version, sent as `client.version` when keyless mode provisions. */
export const PONTIVE_SERVER_VERSION: string = typeof __PONTIVE_SERVER_VERSION__ === "string" ? __PONTIVE_SERVER_VERSION__ : "0.0.0";

/** Options for framework packages built on this one (@pontive/nextjs). */
export interface ServerAuthOptions {
  /** `client.name` when keyless mode provisions an instance. Default `@pontive/server`. */
  clientName?: string;
  /** The project root, where `.env.local` and `.pontive/` live. Default `process.cwd()`. */
  projectDir?: string;
}

/** The route, under `basePath`, that sends the browser to a claim link (keyless mode). */
export const CLAIM_ROUTE = "claim";

/**
 * Server-side sessions on Web `Request`/`Response`.
 *
 * Every field of `config` the app leaves out falls back to its `PONTIVE_*`
 * variable (pontive-spec 47 §6.1), so `createServerAuth()` with nothing is a
 * complete setup when the environment holds them. With no issuer anywhere, in
 * development, it runs in **keyless mode** (§6.2): on first use it creates an
 * unclaimed development instance, writes its settings to `.env.local` and
 * `.pontive/keyless.json`, and uses them at once. Outside development a missing
 * issuer is an error, as ever.
 */
export function createServerAuth(config: ServerAuthConfig = {}, options: ServerAuthOptions = {}): ServerAuth {
  const env = processEnv();
  const merged = withEnvFallback(config, env);
  if (keylessApplies(merged, env)) return createKeylessAuth(merged, options);

  const cfg = resolveConfig(merged);
  // An instance this project created keylessly keeps its claim route after a restart, when the
  // issuer now comes from .env.local: read keyless.json per call, in development only.
  const record = isDevelopment(env) ? () => matchingRecord(projectDir(options), cfg.issuer) : async () => null;
  const runtimeConfig = runtimeConfigFor(cfg);
  return withProviderProps(cfg, createCoreAuth(cfg, runtimeConfig), record, runtimeConfig);
}

/** The instance's runtime config, one copy per process (./runtime-config.ts). */
function runtimeConfigFor(cfg: ResolvedConfig): RuntimeConfigCache {
  return createRuntimeConfigCache({ url: `${cfg.issuer}${RUNTIME_CONFIG_PATH}`, fetch: cfg.fetch });
}

/** The session as the page's widgets read it: who is signed in and where, nothing secret. */
function pageSession(session: Session | null): ProviderSession | null {
  if (!session) return null;
  const { id, email, name, username, picture } = session.user;
  return {
    user: {
      sub: id,
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
      ...(username ? { username } : {}),
      ...(picture ? { picture } : {}),
    },
    organization: session.organization,
  };
}

/** `body[key]` when it is an absolute http(s) URL. */
function urlFrom(body: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = body?.[key];
  return typeof value === "string" && /^https?:\/\//i.test(value) ? value : undefined;
}

function projectDir(options: ServerAuthOptions): string {
  if (options.projectDir) return options.projectDir;
  const proc = (globalThis as { process?: { cwd?: () => string } }).process;
  if (typeof proc?.cwd !== "function") throw new KeylessUnavailableError("keyless mode needs a project directory (process.cwd)");
  return proc.cwd();
}

/** keyless.json's record when it is this issuer's and still holds its claim token; null otherwise, and wherever it can't be read. */
async function matchingRecord(dir: string, issuer: string): Promise<KeylessRecord | null> {
  try {
    const record = await readKeylessRecord(dir);
    return record?.claim_token && record.issuer.replace(/\/+$/, "") === issuer ? record : null;
  } catch {
    return null;
  }
}

/** The plain-text answer the claim route gives when it can't redirect. */
function text(status: number, body: string): Response {
  return new Response(`${body}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

/**
 * The provider's props, and `{basePath}/claim` while the instance is this
 * project's unclaimed one: it mints a claim link with the claim token kept on
 * the server and sends the browser there. The token never reaches the page.
 *
 * The props carry the instance's runtime config when this server has it, so
 * the page loads the kit without asking for it first (pontive-spec 52 §14.5,
 * C1; ./runtime-config.ts).
 */
function withProviderProps(
  cfg: ResolvedConfig,
  core: CoreAuth,
  record: () => Promise<KeylessRecord | null>,
  runtimeConfig: RuntimeConfigCache,
): ServerAuth {
  const claimPath = `${cfg.basePath}/${CLAIM_ROUTE}`;

  async function claim(found: KeylessRecord): Promise<Response> {
    try {
      const link = await claimLinkFor(found, { fetch: cfg.fetch });
      return new Response(null, { status: 302, headers: { location: link.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    } catch (err) {
      if (err instanceof PontiveApiError && err.status === 409) {
        return text(409, "This Pontive instance has already been claimed. Nothing in your app changes; manage it in the Pontive dashboard.");
      }
      if (err instanceof PontiveApiError && err.status === 404) return text(410, goneMessage(found, "expired"));
      cfg.logger.warn("[pontive] could not create a claim link:", err instanceof Error ? err.message : String(err));
      return text(502, "Pontive could not create a claim link just now. Try again, or run `npx pontive claim`.");
    }
  }

  return {
    async handle(request) {
      if (request.method === "GET" && new URL(request.url).pathname === claimPath) {
        const found = await record();
        if (found) return claim(found);
      }
      return core.handle(request);
    },
    getSession: cookieHeader => core.getSession(cookieHeader),
    refresh: request => core.refresh(request),
    prepareFlow: request => core.prepareFlow(request),
    async providerProps(cookieHeader?: string | null): Promise<ProviderProps> {
      // A confidential app's widgets run in server mode (pontive-spec 52): the
      // frontend API through this SDK's own route, each flow bound to an
      // authorization request this server pushes, ending in a code for its
      // callback. Nothing to configure: rendering <Signin> is embedded sign-in.
      const server = cfg.mode === "server";
      const [found, body, session] = await Promise.all([
        record(),
        runtimeConfig.forPage(),
        server && cookieHeader !== undefined ? core.getSession(cookieHeader) : Promise.resolve(undefined),
      ]);
      // Where the widgets reach the frontend API, which forwards it to the issuer as it is.
      const domain = server ? cfg.basePath : cfg.authPath;
      // The signed-in widgets, in server mode (pontive-spec 52 §15.3 items 3
      // and 4): who is signed in, the hosts they call, and the scopes the
      // setup hints name. Their tokens come from this SDK's widget-token route.
      const apiBaseUrl = urlFrom(body, "api_base_url");
      const authzBaseUrl = urlFrom(body, "authz_base_url");
      return {
        appId: cfg.clientId,
        domain,
        ...(found ? { claimUrl: claimPath } : {}),
        ...(server
          ? {
              mode: "server" as const,
              signinUrl: cfg.signInPath,
              signupUrl: cfg.signUpPath,
              issuer: cfg.issuer,
              scope: cfg.scopes,
              ...(apiBaseUrl ? { apiBaseUrl } : {}),
              ...(authzBaseUrl ? { authzBaseUrl } : {}),
              ...(session !== undefined ? { session: pageSession(session) } : {}),
            }
          : {}),
        ...(body ? { runtimeConfig: { url: `${domain}${RUNTIME_CONFIG_PATH}`, body } } : {}),
      };
    },
  };
}

/** One provisioning per project directory per process; the file lock covers other processes. */
const instances = new Map<string, Promise<KeylessInstance>>();
/** Directories whose console message this process has printed. */
const announced = new Set<string>();

/** Forgets the per-process keyless state. For tests. */
export function resetKeylessState(): void {
  instances.clear();
  announced.clear();
}

/**
 * Keyless mode: everything waits for the instance (`keyless.json`'s, or one
 * created now), which is resolved on the first request rather than here,
 * since creating it needs the network.
 */
function createKeylessAuth(merged: ServerAuthConfig, options: ServerAuthOptions): ServerAuth {
  const logger = merged.logger ?? console;
  const tenancyMode = keylessTenancyMode(merged);
  let ready: Promise<ServerAuth> | undefined;
  let gone: KeylessInstanceGoneError | undefined;
  let warnedUnavailable = false;

  async function setup(): Promise<ServerAuth> {
    const dir = projectDir(options);
    const basePath = (merged.basePath ?? "/api/auth").replace(/\/+$/, "");
    let pending = instances.get(dir);
    if (!pending) {
      pending = ensureKeylessInstance({
        dir,
        redirectUris: merged.redirectUri ? [merged.redirectUri] : loopbackCallbacks(basePath),
        client: { name: options.clientName ?? "@pontive/server", version: PONTIVE_SERVER_VERSION },
        ...(tenancyMode ? { tenancyMode } : {}),
        fetch: merged.fetch,
      });
      instances.set(dir, pending);
      pending.catch(() => instances.delete(dir));
    }
    const instance = await pending;

    if (!announced.has(dir)) {
      announced.add(dir);
      logger.warn(`\n${keylessMessage(instance.record, { created: instance.created })}\n`);
    }

    // Next.js and most dev servers read .env.local only at start: the values are used in-process
    // now, and put in process.env for the app's own code (PONTIVE_SECRET_KEY …) until the restart.
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env) {
      for (const [key, value] of Object.entries(instance.env)) {
        if (value !== undefined && !proc.env[key]) proc.env[key] = value;
      }
    }

    if (!merged.clientSecret && !instance.env.PONTIVE_CLIENT_SECRET) {
      throw new Error(
        `@pontive/server: ${KEYLESS_FILE} names ${instance.record.instance_id}, but PONTIVE_CLIENT_SECRET is ` +
          `neither in ${ENV_FILE} nor in the environment. Put it back, or run \`npx pontive init --reset\`.`,
      );
    }

    const cfg = resolveConfig({
      ...merged,
      issuer: merged.issuer || instance.env.PONTIVE_ISSUER,
      clientId: merged.clientId || instance.env.PONTIVE_CLIENT_ID,
      clientSecret: merged.clientSecret || instance.env.PONTIVE_CLIENT_SECRET,
      sessionSecret: merged.sessionSecret || instance.env.PONTIVE_SESSION_SECRET,
      fetch: watchForRefusal(merged.fetch, instance.record, logger),
    });
    const runtimeConfig = runtimeConfigFor(cfg);
    return withProviderProps(cfg, createCoreAuth(cfg, runtimeConfig), () => matchingRecord(dir, cfg.issuer), runtimeConfig);
  }

  function auth(): Promise<ServerAuth> {
    if (gone) return Promise.reject(gone);
    ready ??= setup().catch((err: unknown) => {
      ready = undefined;
      // Expired is final for this process; anything else (the network, a limit) is tried again next request.
      if (err instanceof KeylessInstanceGoneError) gone = err;
      throw err;
    });
    return ready;
  }

  /** An edge runtime (no file system) can't run keyless mode: it proceeds without a session instead. */
  function unavailable(err: unknown): boolean {
    if (!(err instanceof KeylessUnavailableError)) return false;
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      logger.warn(
        `[pontive] ${err.message}. Requests here proceed without a session until the dev server restarts ` +
          "with the PONTIVE_* variables keyless mode wrote to .env.local.",
      );
    }
    return true;
  }

  return {
    async handle(request) {
      try {
        return await (await auth()).handle(request);
      } catch (err) {
        if (unavailable(err)) return text(503, "Pontive keyless mode can't run in this runtime; restart the dev server.");
        throw err;
      }
    },
    async getSession(cookieHeader) {
      try {
        return await (await auth()).getSession(cookieHeader);
      } catch (err) {
        if (unavailable(err)) return null;
        throw err;
      }
    },
    async refresh(request): Promise<RefreshOutcome> {
      try {
        return await (await auth()).refresh(request);
      } catch (err) {
        if (unavailable(err)) return { session: null, setCookies: [], cookieHeader: request.headers.get("cookie") ?? "" };
        throw err;
      }
    },
    async prepareFlow(request): Promise<string[]> {
      try {
        return await (await auth()).prepareFlow(request);
      } catch (err) {
        if (unavailable(err)) return [];
        throw err;
      }
    },
    async providerProps(cookieHeader?: string | null) {
      return (await auth()).providerProps(cookieHeader);
    },
  };
}

/**
 * Says so, once, when the instance refuses the app's credentials (`401` from
 * the token endpoint): it expired, or was claimed and its keys rotated. Keyless
 * mode never creates another instance over it.
 */
export function watchForRefusal(base: typeof fetch | undefined, record: KeylessRecord, logger: Pick<Console, "warn">): typeof fetch {
  const fetchImpl = base ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  let told = false;
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.status === 401 && !told) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(record.issuer)) {
        told = true;
        logger.warn(`[pontive] ${goneMessage(record, "refused")}`);
      }
    }
    return response;
  };
}
