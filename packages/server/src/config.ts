import type { TenancyMode } from "./env";

/** The scopes the SDK signs in with when none are configured (`ServerAuthConfig.scopes`). */
export const DEFAULT_SCOPES = "openid email profile pontive:me:read pontive:me:manage";

/**
 * What an app tells the SDK, and the defaults for everything it doesn't.
 *
 * Whether `clientSecret` is set picks the mode, and nothing else does:
 *
 * - **With a secret** (a confidential oauth app): the server holds the whole
 *   session in a sealed cookie, signs users in through its own routes, and
 *   refreshes in middleware. Needs `sessionSecret`.
 * - **Without one** (a regular app, or a public oauth app): the browser SDK
 *   signs users in and is the only thing that refreshes. The server reads the
 *   access token cookie the auth server keeps current, through the auth proxy,
 *   and sends a lapsed navigation through the auth server's session handshake.
 *
 * Everything beyond the first few fields exists for the rare app that must
 * differ, and its default is the decision the SDK makes for everyone else.
 *
 * **The environment** (pontive-spec 47 §6.1): `issuer`, `clientId`,
 * `clientSecret` and `sessionSecret` fall back to `PONTIVE_ISSUER`,
 * `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET` and `PONTIVE_SESSION_SECRET`
 * when not passed; a value passed always wins. With neither an `issuer` nor
 * `PONTIVE_ISSUER`, development (`NODE_ENV=development`) runs in **keyless
 * mode** (§6.2): the SDK creates an unclaimed development instance on first
 * use and writes its settings to `.env.local`. `PONTIVE_KEYLESS=0` turns that
 * off; outside development a missing issuer is an error.
 */
/** The API of yours the app signs in for (`ServerAuthConfig.api`). */
export interface ApiConfig {
  /** The API's identifier, exactly as registered, such as `api://acme`. Required. */
  resource?: string;
  /** The API's scopes to ask for, such as `["read"]`. */
  scopes?: string[];
}

export interface ServerAuthConfig {
  /**
   * Keyless mode only: the tenancy mode of the instance it provisions, `b2c` (one organization per
   * user) or `b2b` (organizations as your customers). An app that needs fine-grained authorization
   * asks for `b2b`: a `b2c` instance cannot enable it until its project is upgraded. Read when an
   * instance is provisioned, never after: a reused instance keeps its mode. Default
   * `PONTIVE_TENANCY_MODE`, else `b2c`.
   */
  tenancyMode?: TenancyMode;
  /** The Pontive auth domain, e.g. `https://acme.auth.us.pontive.com`. Default `PONTIVE_ISSUER`. */
  issuer?: string;
  /** The app's id. Default `PONTIVE_CLIENT_ID`. */
  clientId?: string;
  /**
   * Set for a confidential app. It is sent on every token call, and is what
   * lets the app hold its refresh token on its server at all. Default
   * `PONTIVE_CLIENT_SECRET`.
   */
  clientSecret?: string;
  /**
   * Encrypts the session cookie. At least 32 characters; rotating it signs
   * everyone out. Required with a `clientSecret`; unused without one, where the
   * server stores nothing. Default `PONTIVE_SESSION_SECRET`.
   */
  sessionSecret?: string;
  /**
   * The app's public origin, e.g. `https://app.acme.com`. Set it for any
   * deployment behind a proxy or in a container, where the request's own URL
   * names the address the server binds to rather than the one a browser uses.
   * Without it the origin comes from `x-forwarded-proto`/`x-forwarded-host`,
   * then the request URL.
   */
  baseUrl?: string;

  /**
   * Without a `clientSecret`: where the auth proxy serves the auth server on
   * this app's origin. Default `/__pontive`, the auth proxy's own default.
   */
  authPath?: string;

  /**
   * The scopes the SDK signs in with. Default `openid email profile
   * pontive:me:read pontive:me:manage`: the me scopes let the profile, session
   * and approval widgets draw their token (pontive-spec 52 §15.3 item 6), and a
   * new app allows them. The billing, member and agent widgets need their own
   * scopes, allowed on the app and named here. No `offline_access`: a new app
   * does not allow it, and the refresh token is issued without it, bounded by
   * the session.
   */
  scopes?: string;
  /**
   * An API of yours the app calls: a registered API (pontive-spec 44). Sign-in
   * names it as the RFC 8707 `resource` and asks for its `scopes` beside the
   * others, so the session's access token is addressed to it (`aud` its
   * identifier) and is refreshed for it. Send `session.accessToken` to the API
   * as `Authorization: Bearer`. One API per sign-in. The widgets draw their own
   * tokens and are unaffected.
   */
  api?: ApiConfig;
  /** Where the SDK's sign-in routes live. Default `/api/auth`. */
  basePath?: string;
  /** Default `${origin}${basePath}/callback`; must be registered on the app verbatim. */
  redirectUri?: string;
  /**
   * The app's own sign-in page, rendering `<Signin>`. Set, a failed sign-in
   * lands here with `?error=`; unset (an app that signs in on the hosted
   * page), it lands on the SDK's error page (`${basePath}/error`), as does
   * any failed embedded sign-in. Default `/login`.
   */
  signInPath?: string;
  /**
   * The app's own sign-up page. With `signInPath`, where the middleware starts
   * the widget's flow with a browser's page load (pontive-spec 52 §14.3): set
   * both to the pages that render `<Signin>` and `<Signup>`. In server mode
   * `providerProps()` gives the provider the same two. Default `/signup`.
   */
  signUpPath?: string;
  /** Where a sign-in lands when it did not start from a page. Default `/`. */
  afterSignInPath?: string;
  /**
   * Where a sign-out lands. The issuer sends the browser back here, so it is
   * registered on the app as a post-logout redirect URI. Default `/`.
   */
  afterSignOutPath?: string;
  /** An OIDC `prompt` to send, e.g. `login`. */
  prompt?: string;
  /** Default `pontive_session`. */
  cookieName?: string;
  /** Default: whether the public origin is https. */
  secureCookies?: boolean;
  /**
   * Whether the SDK's own cookies — the session and the sign-in transaction —
   * are written `SameSite=None; Secure`, so the browser still sends them to a
   * page inside an iframe on another site: an app builder's preview
   * (pontive-spec 06, *SDK in builder previews*). `"auto"`, the default, does
   * so when the public origin is a builder preview host (`*.lovable.app`,
   * `*.lovableproject.com`, `*.vusercontent.net`, `*.v0.app`,
   * `*.webcontainer-api.io`, `*.replit.dev`, …); `true` always, `false`
   * never. Lax everywhere else. A browser that blocks third-party cookies
   * (Safari, Firefox's partitioning) withholds them in the frame anyway.
   */
  iframeSafe?: boolean | "auto";
  /**
   * Whether sign-in uses the auth domain's hosted preview callback as its
   * `redirect_uri` (pontive-spec 06, *Builder previews*): for an app builder's
   * preview, whose host changes per draft and cannot be registered. The app
   * turns the builder on in its *Builder previews* setting, on a development
   * instance. The sign-in then runs in a popup; the callback page hands the
   * code back to this page, which forwards it to the `callback` route, and the
   * code is redeemed here with `redirect_uri` the hosted callback. `"auto"`,
   * the default, does so when the public origin is a preview host of a known
   * builder (`*.lovableproject.com`, `*.vusercontent.net`,
   * `*.<server>.replit.dev`, …); `"always"` everywhere, `"never"` never — for
   * a preview whose exact callback is registered.
   */
  previewCallback?: "auto" | "always" | "never";
  /** The session cookie's lifetime. Default 7 days. */
  sessionMaxAgeSeconds?: number;
  /** Refresh when fewer than this many seconds remain. Default 60. */
  refreshSkewSeconds?: number;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Where the SDK reports a failed refresh or sign-in. Defaults to `console`. */
  logger?: Pick<Console, "warn">;
  /**
   * How many proxies stand in front of this server, each appending to
   * `X-Forwarded-For` the address it accepted the connection from: 1 on Vercel
   * or behind one load balancer, 2 behind a CDN and a load balancer. With a
   * `clientSecret`, the SDK reads the user's address there and vouches for it
   * to the auth server, so its brute-force protection, audit log and sessions
   * see the user and not this server (pontive-spec 52 §14.4). Default
   * `PONTIVE_PROXY_HOPS`, else 1.
   */
  proxyHops?: number;
}

export interface ResolvedConfig {
  /** `server`: a confidential app holding its own session. `browser`: the browser SDK's session, read. */
  mode: "server" | "browser";
  authPath: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  sessionSecret: string;
  baseUrl?: string;
  scopes: string;
  /** The API sign-in names as its `resource` (`ServerAuthConfig.api`). */
  resource?: string;
  basePath: string;
  redirectUri?: string;
  signInPath: string;
  /** Whether the app named its sign-in page (`signInPath` set): its failed hosted sign-ins land there, not on the SDK's error page. */
  ownSignInPage: boolean;
  signUpPath: string;
  afterSignInPath: string;
  afterSignOutPath: string;
  prompt?: string;
  cookieName: string;
  secureCookies?: boolean;
  iframeSafe: boolean | "auto";
  previewCallback: "auto" | "always" | "never";
  sessionMaxAgeSeconds: number;
  refreshSkewSeconds: number;
  fetch: typeof fetch;
  logger: Pick<Console, "warn">;
  proxyHops: number;
}

const SEVEN_DAYS = 7 * 24 * 60 * 60;

export function resolveConfig(config: ServerAuthConfig): ResolvedConfig {
  const mode = config.clientSecret ? "server" : "browser";

  const required: (keyof ServerAuthConfig)[] = ["issuer", "clientId"];
  if (mode === "server") required.push("sessionSecret");
  for (const key of required) {
    if (!config[key]) {
      const env = { issuer: "PONTIVE_ISSUER", clientId: "PONTIVE_CLIENT_ID", sessionSecret: "PONTIVE_SESSION_SECRET" }[key as string];
      throw new Error(`@pontive/server: ${key} is required${env ? ` (pass it, or set ${env})` : ""}`);
    }
  }

  if (mode === "server" && config.sessionSecret!.length < 32) {
    throw new Error("@pontive/server: sessionSecret must be at least 32 characters");
  }

  const proxyHops = config.proxyHops ?? 1;
  if (!Number.isInteger(proxyHops) || proxyHops < 1) {
    throw new Error(`@pontive/server: proxyHops must be a whole number, 1 or more (pass it, or set PONTIVE_PROXY_HOPS)`);
  }

  const api = resolveApi(config.api);

  if (config.baseUrl) {
    try {
      new URL(config.baseUrl);
    } catch {
      throw new Error(`@pontive/server: baseUrl "${config.baseUrl}" is not an absolute URL`);
    }
  }

  return {
    mode,
    authPath: (config.authPath ?? "/__pontive").replace(/\/+$/, ""),
    issuer: config.issuer!.replace(/\/+$/, ""),
    clientId: config.clientId!,
    clientSecret: config.clientSecret || undefined,
    sessionSecret: config.sessionSecret ?? "",
    baseUrl: config.baseUrl ? new URL(config.baseUrl).origin : undefined,
    scopes: withScopes(config.scopes ?? DEFAULT_SCOPES, api?.scopes ?? []),
    resource: api?.resource,
    basePath: (config.basePath ?? "/api/auth").replace(/\/+$/, ""),
    redirectUri: config.redirectUri,
    signInPath: config.signInPath ?? "/login",
    ownSignInPage: config.signInPath !== undefined,
    signUpPath: config.signUpPath ?? "/signup",
    afterSignInPath: config.afterSignInPath ?? "/",
    afterSignOutPath: config.afterSignOutPath ?? "/",
    prompt: config.prompt,
    cookieName: config.cookieName ?? "pontive_session",
    secureCookies: config.secureCookies,
    iframeSafe: config.iframeSafe ?? "auto",
    previewCallback: config.previewCallback ?? "auto",
    sessionMaxAgeSeconds: config.sessionMaxAgeSeconds ?? SEVEN_DAYS,
    refreshSkewSeconds: config.refreshSkewSeconds ?? 60,
    fetch: config.fetch ?? ((...args) => fetch(...args)),
    logger: config.logger ?? console,
    proxyHops,
  };
}

function resolveApi(api: ApiConfig | undefined): { resource: string; scopes: string[] } | undefined {
  if (!api) return undefined;
  const resource = api.resource?.trim();
  if (!resource) throw new Error("@pontive/server: api.resource is required, the API's identifier (pass it, or set the variable you read it from)");
  const scopes = api.scopes ?? [];
  for (const scope of scopes) {
    if (!/^\S+$/.test(scope)) throw new Error(`@pontive/server: api.scopes holds "${scope}", which is not a scope`);
  }

  return { resource, scopes };
}

/** The configured scopes and the API's, each once, in that order. */
function withScopes(scopes: string, extra: string[]): string {
  return [...new Set([...scopes.split(/\s+/).filter(Boolean), ...extra])].join(" ");
}
