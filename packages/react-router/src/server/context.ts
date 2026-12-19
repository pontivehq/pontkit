import { createContext, type RouterContext } from "react-router";
import type { ProviderProps, ServerAuth, Session } from "@pontive/server";

/** What `pontiveMiddleware()` leaves on each request's router context. */
export interface PontiveRequestContext {
  /** Who is signed in, with the access token: the server's alone, never sent to the browser. */
  readonly session: Session | null;
  /** `<PontiveProvider>`'s props for this request, read once: what the browser may know. */
  providerProps(): Promise<ProviderProps>;
  /** The server auth, which the SDK's routes answer with (`handleAuth`). */
  readonly auth: ServerAuth;
  /** Where the SDK's routes live: `/api/auth` unless `basePath` says otherwise. */
  readonly basePath: string;
}

/** The router context `pontiveMiddleware()` sets. */
export const pontiveContext: RouterContext<PontiveRequestContext | null> = createContext<PontiveRequestContext | null>(null);

/** A loader's, action's or middleware's `context`, as far as this package reads and writes it. */
export interface ContextLike {
  get<T>(context: RouterContext<T>): T;
  set<C extends RouterContext>(context: C, value: C extends RouterContext<infer T> ? T : never): void;
}

const NOT_CONFIGURED =
  "@pontive/react-router: pontiveMiddleware() has not run for this request. It runs on the server, " +
  "for every request, once app/root.tsx names it: " +
  "export const middleware: Route.MiddlewareFunction[] = [pontiveMiddleware()]";

/**
 * The request's Pontive context, which `pontiveMiddleware()` set. Throws where
 * the middleware has not run: on a route outside the root's, or with no
 * middleware in app/root.tsx.
 */
export function requestContext(context: Pick<ContextLike, "get"> | undefined): PontiveRequestContext {
  let value: PontiveRequestContext | null = null;
  try {
    value = typeof context?.get === "function" ? context.get(pontiveContext) : null;
  } catch {
    value = null;
  }
  if (!value) throw new Error(NOT_CONFIGURED);
  return value;
}
