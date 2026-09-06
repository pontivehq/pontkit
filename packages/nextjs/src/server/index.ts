/**
 * Proxying the auth endpoints under an app's own origin.
 *
 * Three integrations, one idea. Whichever is used, the SDK is then pointed at
 * the base path rather than the auth hostname:
 *
 * ```ts
 * <Provider env={{ domain: "/__auth", appId, ... }} />
 * ```
 *
 * - `viteAuthProxy` — a Vite dev server, which has a proxy of its own.
 * - `authProxyRewrites` — Next.js, through `next.config.js` rewrites.
 * - `createAuthProxy` — anywhere `Request`/`Response` run: Next middleware and
 *   route handlers, Cloudflare Workers, Hono, Deno, Bun.
 *
 * A static host with no runtime — GitHub Pages, plain S3 — can do none of them,
 * and needs the auth server on a hostname of its own instead.
 */
export { createAuthProxy } from "./proxy";
export type { AuthProxy, AuthProxyOptions } from "./proxy";

export { viteAuthProxy } from "./vite";
export type { ViteAuthProxyOptions, ViteProxyEntry } from "./vite";

export { authProxyRewrites } from "./next";
export type { AuthProxyRewritesOptions, NextRewrite } from "./next";

export { DEFAULT_BASE_PATH, DEFAULT_FORWARDED_PATHS } from "./target";
