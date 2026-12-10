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
export interface ServerAuthConfig {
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
   * With a `clientSecret`: the app signs users in on its own pages, with the
   * `<Signin>` and `<Signup>` widgets, instead of sending them to the hosted
   * sign-in page (pontive-spec 52). `providerProps()` then hands the provider
   * server mode: `domain` is the auth proxy's path (`authPath`), and
   * `authorizationRequestUrl` the `{basePath}/authorization-request` route,
   * where each flow's authorization request is pushed with the client secret.
   * The flow ends in a code for the `callback` route, as a hosted sign-in
   * does, and `logout` revokes such a session at the issuer.
   *
   * Run the auth proxy for `/v1/frontend` on `authPath` (`createAuthProxy`
   * with `paths: ["/v1/frontend"]`) and list the app's origin in its allowed
   * origins. The routes work whether this is set or not; it only decides what
   * `providerProps()` says. Default false: the provider is given the issuer,
   * as before. Unused without a `clientSecret`.
   */
  embeddedSignIn?: boolean;

  /** Default `openid email profile offline_access`. */
  scopes?: string;
  /** Where the SDK's sign-in routes live. Default `/api/auth`. */
  basePath?: string;
  /** Default `${origin}${basePath}/callback`; must be registered on the app verbatim. */
  redirectUri?: string;
  /** The app's own sign-in page: failed sign-ins and signed-out users land here. Default `/login`. */
  signInPath?: string;
  /** Where a sign-in lands when it did not start from a page. Default `/`. */
  afterSignInPath?: string;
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
}

export interface ResolvedConfig {
  /** `server`: a confidential app holding its own session. `browser`: the browser SDK's session, read. */
  mode: "server" | "browser";
  authPath: string;
  embeddedSignIn: boolean;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  sessionSecret: string;
  baseUrl?: string;
  scopes: string;
  basePath: string;
  redirectUri?: string;
  signInPath: string;
  afterSignInPath: string;
  prompt?: string;
  cookieName: string;
  secureCookies?: boolean;
  iframeSafe: boolean | "auto";
  previewCallback: "auto" | "always" | "never";
  sessionMaxAgeSeconds: number;
  refreshSkewSeconds: number;
  fetch: typeof fetch;
  logger: Pick<Console, "warn">;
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
    embeddedSignIn: config.embeddedSignIn === true,
    issuer: config.issuer!.replace(/\/+$/, ""),
    clientId: config.clientId!,
    clientSecret: config.clientSecret || undefined,
    sessionSecret: config.sessionSecret ?? "",
    baseUrl: config.baseUrl ? new URL(config.baseUrl).origin : undefined,
    scopes: config.scopes ?? "openid email profile offline_access",
    basePath: (config.basePath ?? "/api/auth").replace(/\/+$/, ""),
    redirectUri: config.redirectUri,
    signInPath: config.signInPath ?? "/login",
    afterSignInPath: config.afterSignInPath ?? "/",
    prompt: config.prompt,
    cookieName: config.cookieName ?? "pontive_session",
    secureCookies: config.secureCookies,
    iframeSafe: config.iframeSafe ?? "auto",
    previewCallback: config.previewCallback ?? "auto",
    sessionMaxAgeSeconds: config.sessionMaxAgeSeconds ?? SEVEN_DAYS,
    refreshSkewSeconds: config.refreshSkewSeconds ?? 60,
    fetch: config.fetch ?? ((...args) => fetch(...args)),
    logger: config.logger ?? console,
  };
}
