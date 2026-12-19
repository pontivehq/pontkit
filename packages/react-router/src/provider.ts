import { createElement, forwardRef, useMemo } from "react";
import { useNavigate } from "react-router";
import {
  PontiveProvider as ReactProvider,
  type PontProviderElement,
  type PontiveProviderProps,
} from "@pontive/react";

/**
 * Whether React Router may take `path` as a route change: a path on this
 * origin, not under the SDK's routes (`domain` in server mode, `/api/auth`),
 * which the server answers. Anything else is a page load.
 */
export function routable(path: string, domain?: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  const pathname = new URL(path, "http://localhost").pathname;
  return !(domain?.startsWith("/") && (pathname === domain || pathname.startsWith(`${domain}/`)));
}

/**
 * `<PontiveProvider>` for React Router: `@pontive/react`'s, with React Router
 * as the SDK's router (`config.navigate`). "Sign up" on the sign-in page and
 * "Sign in" on the sign-up page are then a route change, not a page load; the
 * SDK's own routes still load the page. An app's own `config.navigate` wins.
 *
 * Give it the root loader's `getPontive()`: `<PontiveProvider {...loaderData.pontive}>`.
 */
export const PontiveProvider = forwardRef<PontProviderElement, PontiveProviderProps>(
  ({ config, ...props }, ref) => {
    const navigateTo = useNavigate();
    const domain = props.domain;
    const withRouter = useMemo(() => {
      if (config?.navigate) return config;
      const navigate = (path: string) => {
        if (routable(path, domain)) void navigateTo(path);
        else window.location.assign(path);
      };
      return { ...config, navigate };
    }, [config, navigateTo, domain]);

    return createElement(ReactProvider, { ...props, config: withRouter, ref });
  },
);

PontiveProvider.displayName = "PontiveProvider";
