/**
 * `@pontive/nuxt/server`: who is signed in, in your server routes.
 *
 * ```ts
 * // server/api/orders.get.ts
 * import { requireSession } from "@pontive/nuxt/server";
 *
 * export default defineEventHandler((event) => {
 *   const session = requireSession(event); // a 401 when no one is signed in
 *   return listOrders(session.user.id);
 * });
 * ```
 *
 * The module's server middleware reads the session cookie and refreshes the
 * access token ahead of every request, so both read what it left: no network.
 *
 * @packageDocumentation
 */
import type { Session } from "@pontive/server";
import { requestContext, type EventWithContext } from "./context";

export type { Organization, Session, SessionUser } from "@pontive/server";
export type { EventWithContext } from "./context";

/** Who is signed in for this request, or null. */
export function getSession(event: EventWithContext): Session | null {
  const context = requestContext(event);
  if (!context) {
    throw new Error("@pontive/nuxt: this request has no session state. Add '@pontive/nuxt' to modules in nuxt.config.ts.");
  }
  return context.session;
}

/**
 * Who is signed in for this request. With no one, throws a 401, which Nuxt
 * sends as the response: a route that needs a user calls this first.
 */
export function requireSession(event: EventWithContext): Session {
  const session = getSession(event);
  if (session) return session;
  // Carries its status the way h3 reads it (`statusCode`, `status`), so it is
  // sent as a 401 on Nuxt's server, whichever h3 it runs.
  throw Object.assign(new Error("No one is signed in."), {
    statusCode: 401,
    status: 401,
    statusMessage: "Unauthorized",
    statusText: "Unauthorized",
  });
}
