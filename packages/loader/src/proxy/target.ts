/**
 * Where a proxied request is sent, and which requests are sent at all.
 *
 * Deliberately not shared with `resolveAuthBaseUrl` in the SDK, which answers a
 * different question. That one resolves what the BROWSER should call and its
 * most useful answer — a bare path like `/__pontive` — is meaningless here: a
 * proxy runs on a server, where there is no page origin for a path to be
 * relative to. Sharing them would mean one function with a mode flag, and the
 * mode that is wrong in either direction is silent.
 */

/**
 * The endpoints an app-level proxy has to carry, and the reason the list is
 * short.
 *
 * These are the requests the browser makes with `fetch` — pontkit's frontend
 * API (`/v1/frontend`: the auth flow, runtime config, widget messages, the
 * theme), the signed-in user's own surface (`/v1/me`: profile, sessions,
 * memberships, billing), and the token endpoint, userinfo and logout. They are the ones that need
 * to be same-origin, because they are the ones carrying cookies under
 * `SameSite=Lax`.
 *
 * Everything else on the auth server is a top-level navigation — `/authorize`,
 * the hosted sign-in page, `/logout` as a redirect — and a `Lax` cookie is
 * sent on those already, whatever origin they are served from. Proxying them
 * would not help, and it would break: the authorization server builds those
 * URLs absolute, on its own hostname, so the browser leaves the proxy at the
 * first redirect anyway.
 *
 * The prefixes are the same the dev-server proxy uses (auth-api,
 * `docs/auth-domains-and-token-storage.md` §3). That is not a coincidence to be
 * tidied away: local development against a shared sandbox domain is the same
 * cross-site problem this solves in production, and the two configurations
 * being identical is what makes the local one a rehearsal.
 */
export const DEFAULT_FORWARDED_PATHS = ["/v1/frontend", "/v1/me", "/oauth2"] as const;

/**
 * Where the endpoints hang off the app's own origin.
 *
 * `__`-prefixed by convention — Clerk uses `/__clerk`, Firebase `/__/auth` —
 * because it has to be a path no real route of the app will ever want.
 */
export const DEFAULT_BASE_PATH = "/__pontive";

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
export function authOrigin(authHost: string): string {
  const configured = (authHost ?? "").trim();

  if (!configured) {
    throw new TypeError("authHost is required");
  }

  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(
    configured.replace(/^https?:\/\//i, "").split("/")[0],
  );

  const scheme = /^https?:\/\//i.test(configured) ? "" : `${loopback ? "http" : "https"}://`;

  let url: URL;
  try {
    url = new URL(`${scheme}${configured}`);
  } catch {
    throw new TypeError(`authHost "${configured}" is not a hostname or an origin`);
  }

  if (url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError(
      `authHost "${configured}" must be a bare origin — the path comes from the request being proxied`,
    );
  }

  if (url.protocol !== "https:" && !loopback) {
    throw new TypeError(`authHost "${configured}" must be https outside loopback`);
  }

  return url.origin;
}

/**
 * A base path with a leading slash and no trailing one, so joining is
 * unambiguous.
 *
 * `"/"` normalises to `""`, which mounts the endpoints at the origin root —
 * `/v1/frontend/...`, `/v1/me/...` and `/oauth2/...` where the app itself is served. That is the
 * shape a Vite dev server has always used, and it stays available because in
 * development the app owns the whole origin and there is nothing to collide
 * with. A deployed app usually does not, which is what the prefix is for.
 */
export function normaliseBasePath(basePath: string): string {
  const trimmed = (basePath ?? "").trim().replace(/\/+$/, "");

  if (trimmed === "") {
    return "";
  }

  if (!trimmed.startsWith("/")) {
    throw new TypeError(`basePath "${basePath}" must start with "/"`);
  }

  return trimmed;
}

/** Whether `pathname` is `prefix` itself or something under it. */
export function isUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}
