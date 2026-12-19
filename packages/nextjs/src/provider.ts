import { createElement, forwardRef, useMemo } from "react";
// next/navigation.js, not next/navigation: next has no exports map, so
// Node resolves the bare subpath only with its file name (an app's tests,
// a script importing @pontive/nextjs/server), and a bundler resolves both
// to the same file.
import { useRouter } from "next/navigation.js";
import {
  PontiveProvider as ReactProvider,
  type PontProviderElement,
  type PontiveProviderProps,
} from "@pontive/react";

/**
 * `<PontiveProvider>` for Next.js: `@pontive/react`'s, with the App Router as the
 * SDK's router (`config.navigate`, `@pontive/oidc-client` 1.13.0). "Sign up"
 * on the sign-in page and "Sign in" on the sign-up page are then a route
 * change, not a page load, and so are Back and Forward between them. Nothing
 * to set up; an app's own `config.navigate` wins.
 *
 * Outside the App Router (the Pages Router) there is no router to pass, and
 * the switch loads the page, as before.
 */
export const PontiveProvider = forwardRef<PontProviderElement, PontiveProviderProps>(
  ({ config, ...props }, ref) => {
    const push = useAppRouterPush();
    const withRouter = useMemo(
      () => (push && !config?.navigate ? { ...config, navigate: push } : config),
      [config, push],
    );

    return createElement(ReactProvider, { ...props, config: withRouter, ref });
  },
);

PontiveProvider.displayName = "PontiveProvider";

/**
 * The App Router's `push`, or undefined outside it.
 *
 * `push` itself, not a function around it: it is the same function on every
 * render, so the provider is not configured again each time.
 */
function useAppRouterPush(): ((path: string) => void) | undefined {
  // `useRouter` throws outside the App Router, and always at the same point
  // in a given app, so the hooks it calls are the same on every render.
  try {
    return useRouter().push;
  } catch {
    return undefined;
  }
}
