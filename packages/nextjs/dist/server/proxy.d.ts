export interface AuthProxyOptions {
    /**
     * The auth server, as a hostname or an origin — the value the SDK's `domain`
     * used to hold, e.g. `tenant.idp.us.pontive.app`.
     */
    authHost: string;
    /**
     * Where the endpoints hang off this app's origin. Defaults to `/__auth`; `"/"`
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
export declare function createAuthProxy(options: AuthProxyOptions): AuthProxy;
