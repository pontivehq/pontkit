import { createMiddleware } from "@tanstack/react-start";
import type { Session } from "@pontive/server";
import { requestContext } from "./context";

/**
 * Who is signed in to this request, with the access token to call your API
 * with, or null. On the server only: in a server function, a server route's
 * handler, or a loader as it runs on the server.
 */
export function getSession(): Session | null {
  return requestContext().session;
}

/**
 * The session, or a 401 when no one is signed in. In a server function the
 * error reaches the caller; in a server route's handler, answer a signed-out
 * request yourself with `getSession()`.
 */
export function requireSession(): Session {
  const session = getSession();
  if (!session) {
    throw Object.assign(new Error("No one is signed in."), { status: 401, statusCode: 401, statusText: "Unauthorized" });
  }
  return session;
}

/**
 * A server-function middleware that refuses a signed-out caller and gives the
 * handler the session as `context.session`. Every server function that reads
 * or changes private data names it: a route's `beforeLoad` decides only what
 * the page shows.
 *
 * ```ts
 * export const getOrders = createServerFn()
 *   .middleware([sessionMiddleware])
 *   .handler(({ context }) => fetchOrders(context.session.accessToken))
 * ```
 */
export const sessionMiddleware = createMiddleware({ type: "function" }).server(({ next }) =>
  next({ context: { session: requireSession() } }),
);
