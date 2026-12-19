/**
 * The React bindings, re-exported, with a `PontiveProvider` that passes the App
 * Router to the SDK (./provider.ts): the switch between the app's sign-in and
 * sign-up pages is then a route change, not a page load.
 *
 * Otherwise client-side usage in a Next.js app is exactly @pontive/react;
 * what this package adds is the server side (sessions, the auth routes, the
 * auth proxy), under the `/server` subpath because it must never reach the
 * browser bundle.
 *
 * The built entry starts with `"use client"` (vite.config.ts): its
 * components can be rendered from a Server Component, and are client
 * components there, with no wrapper file of the app's own.
 */
export * from "@pontive/react";
// Named here, so it is this one and not the React entry's.
export { PontiveProvider } from "./provider";
// pontive.Provider's client half (@pontive/nextjs/server renders it).
export { ServerPropsProvider } from "./server-props";
export type { ServerPropsProviderProps, StreamedProviderProps } from "./server-props";
