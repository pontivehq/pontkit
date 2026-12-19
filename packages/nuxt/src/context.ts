import type { ProviderProps, Session } from "@pontive/server";

/** Where the module keeps a request's Pontive state: `event.context.pontive`. */
export const CONTEXT_KEY = "pontive";

/** The `useState` key the page's provider props travel under, from the server's render to the browser. */
export const STATE_KEY = "pontive:provider";

/** What the module's server middleware leaves on each request. */
export interface PontiveRequestContext {
  /** Who is signed in, refreshed for this request, or null. */
  readonly session: Session | null;
  /** The provider's props for this request's page: read once, nothing secret. */
  providerProps(): Promise<ProviderProps>;
}

/** The part of a request event the module reads: h3's, or `nuxt/server`'s. */
export interface EventWithContext {
  readonly context: object;
}

export function requestContext(event: EventWithContext): PontiveRequestContext | undefined {
  return (event.context as Record<string, unknown>)[CONTEXT_KEY] as PontiveRequestContext | undefined;
}
