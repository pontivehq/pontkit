import { downstreamHeaders, upstreamHeaders } from "./headers";
import {
  DEFAULT_BASE_PATH,
  DEFAULT_FORWARDED_PATHS,
  authOrigin,
  isUnder,
  normaliseBasePath,
} from "@pontive/pontkit-loader/proxy";

export interface AuthProxyOptions {
  /**
   * The auth server, as a hostname or an origin — the value the SDK's `domain`
   * used to hold, e.g. `tenant.idp.us.pontive.app`.
   */
  authHost: string;
  /**
   * Where the endpoints hang off this app's origin. Defaults to `/__pontive`; `"/"`
   * mounts them at the root, which is the shape a dev server uses.
   *
   * Whatever this is, it is also what the SDK's `domain` must be set to.
   */
  basePath?: string;
  /** Which upstream prefixes may be forwarded. Defaults to the SDK's surface. */
  paths?: readonly string[];
  /** The fetch to send upstream requests with. For tests and custom agents. */
  fetch?: typeof globalThis.fetch;
}

export interface AuthProxy {
  /** Whether this request is one the proxy should carry. */
  handles(request: Request): boolean;
  /** Carries it, and answers with whatever the auth server said. */
  forward(request: Request): Promise<Response>;
  /** The normalised base path, for building the SDK's `domain`. */
  readonly basePath: string;
  /** The upstream origin. */
  readonly origin: string;
  /** Path patterns for a framework that routes by them, e.g. Next's matcher. */
  readonly matcher: string[];
}

/**
 * A reverse proxy for the auth endpoints, as a Web-standard request handler.
 *
 * Why an app would run one: a browser only treats a cookie as first-party when
 * it comes from the origin the page is on. An app on `app.acme.com` talking to
 * an auth server on another hostname is cross-site, so the refresh cookie is a
 * third-party cookie — blocked outright in Safari, and on borrowed time
 * everywhere else. Proxying the endpoints under the app's own origin makes them
 * first-party, and `SameSite=Lax` holds with no DNS record, no certificate, and
 * nothing to verify.
 *
 * What it deliberately does NOT do is rewrite anything. It does not touch the
 * cookies in either direction, does not follow redirects, and does not present
 * the app's own Host upstream — the auth server resolves which project it is
 * answering as from Host, so the canonical one has to arrive intact. That is
 * also why this needs no secret: unlike Clerk's equivalent, whose Frontend API
 * is multi-tenant on one hostname and must be told which instance to be, the
 * hostname here already says it.
 *
 * Runs anywhere `Request` and `Response` do: Next.js middleware and route
 * handlers, Cloudflare Workers, Hono, Deno, Bun. A Vite dev server does not need
 * it — see `viteAuthProxy`, which configures Vite's own proxy instead.
 */
export function createAuthProxy(options: AuthProxyOptions): AuthProxy {
  const origin = authOrigin(options.authHost);
  const basePath = normaliseBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  const paths = options.paths ?? DEFAULT_FORWARDED_PATHS;
  const send = options.fetch ?? globalThis.fetch;

  /**
   * The upstream URL, or null when this is not a request to carry.
   *
   * Resolved through `URL` before the prefix check, not after, so a path that
   * climbs out of the base — `/__pontive/../admin` — is tested as what it actually
   * addresses rather than as what it looks like. It cannot leave the origin;
   * this is what stops it reaching a path the caller did not open up.
   */
  function upstreamFor(request: Request): URL | null {
    const url = new URL(request.url);

    if (!isUnder(url.pathname, basePath)) {
      return null;
    }

    const rest = url.pathname.slice(basePath.length) || "/";
    const upstream = new URL(`${rest}${url.search}`, origin);

    if (upstream.origin !== origin) {
      return null;
    }

    return paths.some((prefix) => isUnder(upstream.pathname, prefix)) ? upstream : null;
  }

  return {
    basePath,
    origin,

    matcher: paths.map((prefix) => `${basePath}${prefix}/:path*`),

    handles(request: Request): boolean {
      return upstreamFor(request) !== null;
    },

    async forward(request: Request): Promise<Response> {
      const upstream = upstreamFor(request);

      if (!upstream) {
        // The caller routed something here that this proxy does not carry.
        // Answered rather than passed through, because passing it through would
        // mean the app's own router handling a URL under a prefix it has
        // otherwise given away.
        return new Response("Not Found", { status: 404 });
      }

      // A GET or HEAD has no body to stream, and `duplex` is required by the
      // fetch spec for the ones that do.
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;

      try {
        const response = await send(upstream, {
          method: request.method,
          headers: upstreamHeaders(request),
          body,
          // Passed to the browser as-is. Followed here, a 302 from /authorize
          // would be resolved server-side and the browser would never see the
          // navigation it is supposed to make.
          redirect: "manual",
          ...(body ? { duplex: "half" } : {}),
        } as RequestInit);

        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: downstreamHeaders(response),
        });
      } catch (error) {
        // The auth server is unreachable from here. 502 rather than 500: the
        // failure is upstream, and the distinction is the first thing anyone
        // debugging a proxy wants to know.
        console.warn(`Could not reach the auth server at ${origin}:`, error);

        return new Response("Bad Gateway", { status: 502 });
      }
    },
  };
}
