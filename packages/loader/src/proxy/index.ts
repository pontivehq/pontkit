/**
 * The framework-neutral half of the auth proxy.
 *
 * An app is cross-site with its auth server unless the auth endpoints are
 * served from the app's own origin, and a cross-site refresh cookie is a
 * third-party cookie: dropped by Safari outright, withheld everywhere under
 * SameSite=Lax. A proxy on the app's origin is what makes those cookies
 * first-party.
 *
 * None of this is Next-specific, and the Vite adapter is here rather than in
 * @pontive/pontkit-nextjs because a Vite app depending on a package named for
 * another meta-framework is a wart, not a design. @pontive/pontkit-nextjs keeps
 * only its own adapter and imports these primitives.
 *
 * Nothing here imports Vite: the proxy entry is described structurally, so a
 * consumer's Vite version is not part of this package's types.
 */
export {
  DEFAULT_BASE_PATH,
  DEFAULT_FORWARDED_PATHS,
  authOrigin,
  isUnder,
  normaliseBasePath,
} from "./target";

export { viteAuthProxy } from "./vite";
export type { ViteAuthProxyOptions, ViteProxyEntry } from "./vite";
