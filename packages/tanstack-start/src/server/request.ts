import { createServerAuth, type ProviderProps, type ServerAuth, type ServerAuthConfig } from "@pontive/server";
import { CONTEXT_KEY, type PontiveRequestContext } from "./context";

type Env = Readonly<Record<string, string | undefined>>;

/** `process.env`, or nothing where there is no `process`. */
function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

/**
 * The server auth for `pontiveMiddleware()`'s config, made on the first
 * request, so the `PONTIVE_*` variables are read inside a handler, never
 * at module scope. The API sign-in asks a token for is `api.resource`, else
 * `PONTIVE_API_IDENTIFIER`, so the app names only its scopes.
 */
export function createAuth(config: ServerAuthConfig = {}, env: Env = processEnv()): ServerAuth {
  const resource = config.api?.resource || env.PONTIVE_API_IDENTIFIER?.trim() || undefined;
  return createServerAuth(resource ? { ...config, api: { ...config.api, resource } } : config);
}

/** The request middleware's arguments, as far as this file reads them. */
export interface RequestArgs<T extends { response: Response }> {
  readonly request: Request;
  next(options: { context: { [CONTEXT_KEY]: PontiveRequestContext } }): PromiseLike<T> | T;
}

/**
 * `pontiveMiddleware()`, for every request Start handles:
 *
 * - the SDK's routes under `basePath` (`/login`, `/callback`, `/logout`,
 *   `/switch-organization`, the widgets' frontend API) answer here;
 * - anything else has its session refreshed when the access token is due,
 *   with the new cookies on its response and on the request, for whatever
 *   reads them next;
 * - a signed-in page load whose token lapsed in browser mode goes through
 *   the auth server's handshake and comes straight back;
 * - a signed-out load of the sign-in or sign-up page starts its flow with the
 *   page (pontive-spec 52 §14.3).
 *
 * The session and the provider's props go on as the request's context, under
 * `pontive`.
 */
export async function handleRequest<T extends { response: Response }>(
  auth: ServerAuth,
  { request, next }: RequestArgs<T>,
): Promise<Response | T> {
  const routed = await auth.handle(request);
  if (routed) return routed;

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
  };
  const result = await next({ context: { [CONTEXT_KEY]: pontive } });

  const cookies = [...outcome.setCookies, ...prepared];
  return cookies.length > 0 ? { ...result, response: withCookies(result.response, cookies) } : result;
}

/**
 * Whether a request is the browser loading a page, the one kind of request a
 * redirect through the handshake can serve. A server function's call, a form
 * post or a fetch would receive the handshake's redirect chain instead of
 * what it asked for; those go on without a session.
 */
export function isPageNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/** The response with the cookies appended, copied first when its headers are immutable. */
function withCookies(response: Response, cookies: readonly string[]): Response {
  let target = response;
  try {
    for (const cookie of cookies) target.headers.append("set-cookie", cookie);
    return target;
  } catch {
    target = new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    for (const cookie of cookies) target.headers.append("set-cookie", cookie);
    return target;
  }
}
