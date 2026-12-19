/**
 * Pontive for React Router 8 framework mode, the half that runs in the page:
 * the React bindings, re-exported, with a `PontiveProvider` that navigates
 * with React Router (./provider.ts).
 *
 * The server half, `pontiveMiddleware()` for app/root.tsx, the SDK's resource
 * route and the session for loaders and actions, is
 * `@pontive/react-router/server`.
 */
export * from "@pontive/react";
// Named here, so it is this one and not the React entry's.
export { PontiveProvider, routable } from "./provider";
export type { JsonValue, PontiveProps } from "./props";
export type { ProviderProps, ProviderSession, ProviderSessionUser } from "@pontive/server";
