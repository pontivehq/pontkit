import {
  DEFAULT_BASE_PATH,
  DEFAULT_FORWARDED_PATHS,
  authOrigin,
  normaliseBasePath,
} from "@pontive/pontkit-loader/proxy";

export interface NextRewrite {
  source: string;
  destination: string;
}

export interface AuthProxyRewritesOptions {
  authHost: string;
  basePath?: string;
  paths?: readonly string[];
}

/**
 * The auth endpoints, proxied by Next's own rewrites.
 *
 * ```js
 * // next.config.js
 * rewrites: async () => authProxyRewrites({ authHost: process.env.SB_AUTH_DOMAIN })
 * ```
 *
 * The cheapest Next integration there is, and the one to reach for first: a
 * rewrite to an external destination sends the destination's Host upstream,
 * which is exactly what the auth server needs, so there is no header to
 * configure and nothing to get wrong. Middleware (`createAuthProxy`) is for when
 * something else has to happen on the way through — a client IP to resolve, a
 * header to add, a path to decide at runtime.
 */
export function authProxyRewrites(options: AuthProxyRewritesOptions): NextRewrite[] {
  const origin = authOrigin(options.authHost);
  const basePath = normaliseBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  const paths = options.paths ?? DEFAULT_FORWARDED_PATHS;

  return paths.map((prefix) => ({
    source: `${basePath}${prefix}/:path*`,
    destination: `${origin}${prefix}/:path*`,
  }));
}
