import { createServerAuth, type ProviderProps, type ServerAuth, type ServerAuthConfig } from "@pontive/server";
import { pontiveContext, type ContextLike, type PontiveRequestContext } from "./context";

type Env = Readonly<Record<string, string | undefined>>;

/** `process.env`, or nothing where there is no `process`. */
function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

/**
 * The server auth for `pontiveMiddleware()`'s config, made on the first
 * request, so the `PONTIVE_*` variables are read inside a handler, never at
 * module scope. The API sign-in asks a token for is `api.resource`, else
 * `PONTIVE_API_IDENTIFIER`, so the app names only its scopes.
 */
export function createAuth(config: ServerAuthConfig = {}, env: Env = processEnv()): ServerAuth {
  const resource = config.api?.resource || env.PONTIVE_API_IDENTIFIER?.trim() || undefined;
  return createServerAuth(resource ? { ...config, api: { ...config.api, resource } } : config);
}

/** Where the SDK's routes live for `config`. */
export function basePathOf(config: ServerAuthConfig): string {
  return (config.basePath ?? "/api/auth").replace(/\/+$/, "");
}

/** The middleware's arguments, as far as this file reads them. */
export interface MiddlewareArgs {
  readonly request: Request;
  readonly context: ContextLike;
}

/**
 * `pontiveMiddleware()`, for every request the root route serves (pages,
 * their data requests, resource routes):
 *
 * - a request for the SDK's routes under `basePath` goes on untouched, to the
 *   resource route that answers it (`handleAuth`);
 * - anything else has its session refreshed when the access token is due,
 *   with the new cookies on its response and on the request, for whatever
 *   reads them next;
 * - a signed-in page load whose token lapsed in browser mode goes through the
 *   auth server's handshake and comes straight back;
 * - a signed-out load of the sign-in or sign-up page starts its flow with the
 *   page (pontive-spec 52 §14.3).
 *
 * The session and the provider's props go on the router context, for
 * `getSession()`, `requireSession()`, `requireAuth()` and `getPontive()`.
 */
export async function handleRequest(
  auth: ServerAuth,
  basePath: string,
  { request, context }: MiddlewareArgs,
  next: () => Promise<Response>,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname === basePath || pathname.startsWith(`${basePath}/`)) {
    context.set(pontiveContext, { session: null, providerProps: () => auth.providerProps(""), auth, basePath });
    return next();
  }

  const outcome = await auth.refresh(request);
  if (outcome.handshake && isPageNavigation(request)) {
    return new Response(null, { status: 302, headers: { location: outcome.handshake, "cache-control": "no-store" } });
  }

  if (outcome.setCookies.length > 0) {
    try {
      request.headers.set("cookie", outcome.cookieHeader);
    } catch {
      // Immutable headers: the session below is what the app reads.
    }
  }
  const prepared = outcome.session ? [] : await auth.prepareFlow(request);

  let props: Promise<ProviderProps> | undefined;
  const pontive: PontiveRequestContext = {
    session: outcome.session,
    providerProps: () => (props ??= auth.providerProps(outcome.cookieHeader)),
    auth,
    basePath,
  };
  context.set(pontiveContext, pontive);

  const cookies = [...outcome.setCookies, ...prepared];
  if (cookies.length === 0) return next();
  try {
    return withCookies(await next(), cookies);
  } catch (thrown) {
    // A Response thrown below still carries the rotated cookies, or the next
    // request would present a refresh token already spent.
    if (thrown instanceof Response) throw withCookies(thrown, cookies);
    throw thrown;
  }
}

/**
 * Whether a request is the browser loading a page, the one kind of request a
 * redirect through the handshake can serve. A client navigation's data
 * request, a form post or a fetch would receive the handshake's redirect
 * chain instead of what it asked for; those go on without a session.
 */
export function isPageNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/** The response with the cookies appended, copied first when its headers are immutable. */
function withCookies(response: Response, cookies: readonly string[]): Response {
  try {
    for (const cookie of cookies) response.headers.append("set-cookie", cookie);
    return response;
  } catch {
    const copy = new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    for (const cookie of cookies) copy.headers.append("set-cookie", cookie);
    return copy;
  }
}
