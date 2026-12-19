/**
 * Proxying the auth endpoints under an app's own origin.
 *
 * Three integrations, one idea. Whichever is used, the SDK is then pointed at
 * the base path rather than the auth hostname:
 *
 * ```ts
 * <PontiveProvider domain="/__pontive" appId={appId} ... />
 * ```
 *
 * - `authProxyRewrites` — Next.js, through `next.config.js` rewrites.
 * - `createAuthProxy` — anywhere `Request`/`Response` run: Next middleware and
 *   route handlers, Cloudflare Workers, Hono, Deno, Bun.
 *
 * A static host with no runtime — GitHub Pages, plain S3 — can do none of them,
 * and needs the auth server on a hostname of its own instead.
 *
 * The Vite dev-server adapter lives in @pontive/pontkit-loader/proxy, along
 * with the primitives both share. A Vite app has no business depending on a
 * package named for another meta-framework.
 */
export { createAuthProxy } from "./proxy";
export type { AuthProxy, AuthProxyOptions } from "./proxy";

export { authProxyRewrites } from "./next";
export type { AuthProxyRewritesOptions, NextRewrite } from "./next";

export { DEFAULT_BASE_PATH, DEFAULT_FORWARDED_PATHS } from "@pontive/pontkit-loader/proxy";

// Server-side sessions: sign-in routes, auth() and a refreshing middleware.
export { pontiveAuth } from "./auth";
export type { MiddlewareDecision, PontiveAuth, PontiveProviderProps, ProviderProps, ServerAuthConfig, Session, SessionUser } from "./auth";

// Organization-scoped sessions: `session.organization`, and the route that
// switches it (link or redirect to switchOrganizationPath).
export { ORGANIZATION_ERROR_PARAM, switchOrganizationPath } from "@pontive/server";
export type { Organization } from "@pontive/server";
