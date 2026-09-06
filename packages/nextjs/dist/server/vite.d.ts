/**
 * The shape of one entry in Vite's `server.proxy`.
 *
 * Declared here rather than imported from Vite so that nothing which imports
 * this module needs Vite installed, and so the published types do not depend on
 * a particular version of it. It is structural: Vite accepts this object.
 */
export interface ViteProxyEntry {
    target: string;
    changeOrigin: boolean;
    rewrite: (path: string) => string;
}
export interface ViteAuthProxyOptions {
    authHost: string;
    basePath?: string;
    paths?: readonly string[];
}
/**
 * The auth endpoints, proxied through a Vite dev server.
 *
 * ```ts
 * // vite.config.ts
 * server: { proxy: viteAuthProxy({ authHost: env.VITE_SB_AUTH_DOMAIN }) }
 * ```
 *
 * Vite already has a proxy; what it does not have is the knowledge of which
 * paths to carry and what to do with Host, and both of those are easy to get
 * wrong in ways that fail silently. So this is a config generator rather than a
 * request handler — `createAuthProxy` is for runtimes that have no proxy of
 * their own.
 *
 * Worth doing even where the browser would tolerate the cross-site setup,
 * because it is the same topology production runs on: a dev server that proxies
 * is rehearsing the deployment, and a dev server that does not is testing a
 * configuration no user will ever have. It is also the only way an embedded
 * sign-in flow works in Safari, which blocks third-party cookies outright.
 */
export declare function viteAuthProxy(options: ViteAuthProxyOptions): Record<string, ViteProxyEntry>;
