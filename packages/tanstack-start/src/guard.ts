import { redirect } from "@tanstack/react-router";
import type { ProviderProps } from "@pontive/server";

/** A route's context, as far as `requireAuth()` reads it: the root route's `getPontive()`. */
export interface GuardContext {
  readonly pontive?: Pick<ProviderProps, "domain" | "session">;
}

/**
 * A route's `beforeLoad` that sends a signed-out visitor to sign in, and back
 * to the page after:
 *
 * ```ts
 * export const Route = createFileRoute('/orders')({ beforeLoad: requireAuth(), component: Orders })
 * ```
 *
 * It decides what the browser shows, not what the user may do: the server
 * functions that read the data check the session themselves
 * (`sessionMiddleware`).
 */
export function requireAuth() {
  return ({ context, location }: { context: GuardContext; location: { href: string } }): void => {
    const pontive = context.pontive;
    if (!pontive) {
      throw new Error(
        "@pontive/tanstack-start: requireAuth() reads the session the root route loads. " +
          "Add beforeLoad: async () => ({ pontive: await getPontive() }) to src/routes/__root.tsx.",
      );
    }
    if (pontive.session) return;
    const base = pontive.domain.startsWith("/") ? pontive.domain : "/api/auth";
    throw redirect({ href: `${base}/login?${new URLSearchParams({ returnTo: location.href })}`, reloadDocument: true });
  };
}
