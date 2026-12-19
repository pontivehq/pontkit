/**
 * Pontive for TanStack Start, the half that runs in the page: the React
 * bindings, re-exported, with a `PontiveProvider` that navigates with TanStack
 * Router (./provider.ts), `getPontive()` for the root route, and
 * `requireAuth()` for a route's `beforeLoad`.
 *
 * The server half, `pontiveMiddleware()` for `src/start.ts` and the session
 * for server functions, is `@pontive/tanstack-start/server`.
 */
export * from "@pontive/react";
// Named here, so it is this one and not the React entry's.
export { PontiveProvider, routable } from "./provider";
export { getPontive, type JsonValue, type PontiveProps } from "./get-pontive";
export { requireAuth, type GuardContext } from "./guard";
export type { ProviderProps, ProviderSession, ProviderSessionUser } from "@pontive/server";
