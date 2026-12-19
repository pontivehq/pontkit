import type { ProviderProps, ServerAuth } from "@pontive/server";
import { CONTEXT_KEY, type PontiveRequestContext } from "../../context";

/**
 * The request event as `nuxt/server` hands it to a handler: the web request,
 * the response's headers, the context; and on Nuxt 4's server, h3's own
 * request and headers beside them.
 */
export interface RequestEventLike {
  readonly req: Request;
  readonly res: { readonly headers: Pick<Headers, "append"> };
  readonly context: object;
  readonly node?: { readonly req: { headers: Record<string, string | string[] | undefined> } };
  readonly headers?: Headers;
}

/**
 * The module's server middleware, for every request:
 *
 * - the SDK's routes under `basePath` (`/login`, `/callback`, `/logout`,
 *   `/switch-organization`, the widgets' frontend API) answer here;
 * - anything else has its session refreshed when the access token is due,
 *   with the new cookies set on its response and passed on to whatever
 *   handles it next, so a page rendered now and the `$fetch` calls it makes
 *   read the new token, never the one the browser sent;
 * - a signed-in page load whose token lapsed in browser mode goes through
 *   the auth server's handshake and comes straight back;
 * - a signed-out load of the sign-in or sign-up page starts its flow with
 *   the page (pontive-spec 52 §14.3).
 *
 * It leaves the session and the provider's props on `event.context.pontive`.
 */
export async function handleRequest(auth: ServerAuth, event: RequestEventLike): Promise<Response | undefined> {
  const request = event.req;
  const routed = await auth.handle(request);
  if (routed) return routed;

  const outcome = await auth.refresh(request);
  if (outcome.handshake && isPageNavigation(request)) {
    return new Response(null, { status: 302, headers: { location: outcome.handshake, "cache-control": "no-store" } });
  }

  if (outcome.setCookies.length > 0) forwardCookies(event, outcome.cookieHeader);
  const prepared = outcome.session ? [] : await auth.prepareFlow(request);
  for (const cookie of [...outcome.setCookies, ...prepared]) event.res.headers.append("set-cookie", cookie);

  let props: Promise<ProviderProps> | undefined;
  const context: PontiveRequestContext = {
    session: outcome.session,
    providerProps: () => (props ??= auth.providerProps(outcome.cookieHeader)),
  };
  (event.context as Record<string, unknown>)[CONTEXT_KEY] = context;
  return undefined;
}

/**
 * Whether a request is the browser loading a page, the one kind of request a
 * redirect through the handshake can serve. A `$fetch`, a form post or a
 * payload request would receive the handshake's redirect chain instead of
 * what it asked for; those go on without a session.
 */
export function isPageNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/**
 * The refreshed `Cookie` header, for everything after this middleware: h3's
 * request (which `useRequestHeaders()` and Nuxt's own `$fetch` forwarding
 * read), h3's headers and the web request, which may each have been read
 * already.
 */
function forwardCookies(event: RequestEventLike, cookieHeader: string): void {
  if (event.node?.req) event.node.req.headers.cookie = cookieHeader;
  for (const headers of [event.headers, event.req.headers]) {
    try {
      headers?.set("cookie", cookieHeader);
    } catch {
      // Immutable headers: nothing later reads them.
    }
  }
}
