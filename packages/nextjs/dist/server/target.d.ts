/**
 * Where a proxied request is sent, and which requests are sent at all.
 *
 * Deliberately not shared with `resolveAuthBaseUrl` in the SDK, which answers a
 * different question. That one resolves what the BROWSER should call and its
 * most useful answer — a bare path like `/__auth` — is meaningless here: a
 * proxy runs on a server, where there is no page origin for a path to be
 * relative to. Sharing them would mean one function with a mode flag, and the
 * mode that is wrong in either direction is silent.
 */
/**
 * The endpoints an app-level proxy has to carry, and the reason the list is
 * short.
 *
 * These are the requests the browser makes with `fetch` — the auth flow, the
 * token endpoint, userinfo, logout, branding CSS. They are the ones that need
 * to be same-origin, because they are the ones carrying cookies under
 * `SameSite=Lax`.
 *
 * Everything else on the auth server is a top-level navigation — `/authorize`,
 * the hosted sign-in page, `/end_session` as a redirect — and a `Lax` cookie is
 * sent on those already, whatever origin they are served from. Proxying them
 * would not help, and it would break: the authorization server builds those
 * URLs absolute, on its own hostname, so the browser leaves the proxy at the
 * first redirect anyway.
 *
 * The two prefixes are the same pair the dev-server proxy uses (auth-api,
 * `docs/auth-domains-and-token-storage.md` §3). That is not a coincidence to be
 * tidied away: local development against a shared sandbox domain is the same
 * cross-site problem this solves in production, and the two configurations
 * being identical is what makes the local one a rehearsal.
 */
export declare const DEFAULT_FORWARDED_PATHS: readonly ["/auth/v1", "/oauth2"];
/**
 * Where the endpoints hang off the app's own origin.
 *
 * `__`-prefixed by convention — Clerk uses `/__clerk`, Firebase `/__/auth` —
 * because it has to be a path no real route of the app will ever want.
 */
export declare const DEFAULT_BASE_PATH = "/__auth";
/**
 * The auth server, as an origin.
 *
 * Accepts `tenant.idp.us.pontive.app` or `https://tenant.idp.us.pontive.app`,
 * and nothing with a path: the upstream path comes from the incoming request,
 * and a base path here would be silently prepended to endpoints the auth server
 * does not serve.
 *
 * `http://` is inferred for loopback only, and accepted only there. A proxy is
 * the one hop a refresh token cannot be carried over in the clear — it is the
 * hop that exists precisely so the cookie is first-party — and the failure is
 * invisible from the browser, which sees its own `https://` origin either way.
 */
export declare function authOrigin(authHost: string): string;
/**
 * A base path with a leading slash and no trailing one, so joining is
 * unambiguous.
 *
 * `"/"` normalises to `""`, which mounts the endpoints at the origin root —
 * `/auth/v1/...` and `/oauth2/...` where the app itself is served. That is the
 * shape a Vite dev server has always used, and it stays available because in
 * development the app owns the whole origin and there is nothing to collide
 * with. A deployed app usually does not, which is what the prefix is for.
 */
export declare function normaliseBasePath(basePath: string): string;
/** Whether `pathname` is `prefix` itself or something under it. */
export declare function isUnder(pathname: string, prefix: string): boolean;
