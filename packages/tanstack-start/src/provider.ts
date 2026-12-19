import { createElement, forwardRef, useMemo } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  PontiveProvider as ReactProvider,
  type PontProviderElement,
  type PontiveProviderProps,
} from "@pontive/react";

/** The router, as far as `routable()` reads it. */
export interface MatchingRouter {
  getMatchedRoutes(pathname: string): readonly [unknown, unknown, unknown];
}

/**
 * Whether the router renders `path` itself: a path on this origin with a
 * route of its own, and not under the SDK's routes (`domain` in server mode,
 * `/api/auth`), which the server answers. Anything else is a page load.
 */
export function routable(router: MatchingRouter, path: string, domain?: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  const pathname = new URL(path, "http://localhost").pathname;
  if (domain?.startsWith("/") && (pathname === domain || pathname.startsWith(`${domain}/`))) return false;
  return router.getMatchedRoutes(pathname)[2] !== undefined;
}

/**
 * `<PontiveProvider>` for TanStack Start: `@pontive/react`'s, with TanStack
 * Router as the SDK's router (`config.navigate`). "Sign up" on the sign-in
 * page and "Sign in" on the sign-up page are then a route change, not a page
 * load; a path the router has no route for, and the SDK's own routes, still
 * load the page. An app's own `config.navigate` wins.
 *
 * Give it the root route's `getPontive()`: `<PontiveProvider {...pontive}>`.
 */
export const PontiveProvider = forwardRef<PontProviderElement, PontiveProviderProps>(
  ({ config, ...props }, ref) => {
    const router = useRouter({ warn: false }) as (MatchingRouter & { navigate(options: { href: string }): Promise<void> }) | undefined;
    const domain = props.domain;
    const withRouter = useMemo(() => {
      if (!router || config?.navigate) return config;
      const navigate = (path: string) => {
        if (routable(router, path, domain)) void router.navigate({ href: path });
        else window.location.assign(path);
      };
      return { ...config, navigate };
    }, [config, router, domain]);

    return createElement(ReactProvider, { ...props, config: withRouter, ref });
  },
);

PontiveProvider.displayName = "PontiveProvider";
