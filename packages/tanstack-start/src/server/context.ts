import { getGlobalStartContext } from "@tanstack/react-start";
import type { ProviderProps, Session } from "@pontive/server";

/** The key `pontiveMiddleware()` leaves its context under. */
export const CONTEXT_KEY = "pontive";

/** What `pontiveMiddleware()` leaves on each request's context. */
export interface PontiveRequestContext {
  /** Who is signed in, with the access token: the server's alone, never sent to the browser. */
  readonly session: Session | null;
  /** `<PontiveProvider>`'s props for this request, read once: what the browser may know. */
  providerProps(): Promise<ProviderProps>;
}

const NOT_CONFIGURED =
  "@pontive/tanstack-start: pontiveMiddleware() has not run for this request. It runs on the server, " +
  "for every request, once src/start.ts names it: " +
  "createStart(() => ({ requestMiddleware: [pontiveMiddleware()] }))";

/**
 * The request's Pontive context, which `pontiveMiddleware()` left on Start's
 * global context. Throws in the browser, and on a server where the middleware
 * has not run.
 */
export function requestContext(): PontiveRequestContext {
  let context: Record<string, unknown> | undefined;
  try {
    context = getGlobalStartContext() as Record<string, unknown> | undefined;
  } catch {
    context = undefined;
  }
  const pontive = context?.[CONTEXT_KEY] as PontiveRequestContext | undefined;
  if (!pontive) throw new Error(NOT_CONFIGURED);
  return pontive;
}
