/**
 * The React bindings, re-exported, with a `Provider` that passes the App
 * Router to the SDK (./provider.ts): the switch between the app's sign-in and
 * sign-up pages is then a route change, not a page load.
 *
 * Otherwise client-side usage in a Next.js app is exactly @pontive/react;
 * what this package adds is the server side (sessions, the auth routes, the
 * auth proxy), under the `/server` subpath because it must never reach the
 * browser bundle.
 */
export * from "@pontive/react";
// Named here, so it is this one and not the React entry's.
export { Provider } from "./provider";
