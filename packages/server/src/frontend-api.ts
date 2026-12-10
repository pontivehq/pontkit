import { downstreamHeaders, upstreamHeaders } from "./proxy-headers";

/**
 * The auth server's frontend API, which the sign-in and sign-up widgets call
 * (`/v1/frontend/authflows/…`, the instance's settings and copy).
 */
export const FRONTEND_API_PREFIX = "/v1/frontend";

export interface FrontendApiForward {
  /** The auth server: the issuer. */
  issuer: string;
  /** The SDK's route, under which `/v1/frontend` is forwarded. */
  basePath: string;
  fetch: typeof globalThis.fetch;
  /** The app's own cookies (its session and sign-in transaction): never sent upstream. */
  ownCookie: (name: string) => boolean;
  logger: { warn: (...args: unknown[]) => void };
}

/**
 * The `Cookie` header without the app's own cookies, every other pair kept as
 * the browser sent it (same-named ones included), or "" when none is left.
 */
function withoutOwnCookies(header: string | null, ownCookie: (name: string) => boolean): string {
  if (!header) return "";

  return header
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => {
      if (!pair) return false;
      const eq = pair.indexOf("=");

      return !ownCookie((eq < 0 ? pair : pair.slice(0, eq)).trim());
    })
    .join("; ");
}

function isUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Forwards `{basePath}/v1/frontend/…` to the issuer's `/v1/frontend/…`, or
 * answers null for any other path (pontive-spec 52 §6.1).
 *
 * A confidential app's widgets call the frontend API through the SDK's own
 * route, so the app mounts no auth proxy: the route it already serves for
 * sign-in, callback and sign-out carries it. Same-origin, so the flow cookie
 * the auth server sets is first-party here, and the page needs no CORS.
 *
 * Forwarded by the auth proxy's rules (`proxy-headers.ts`): the issuer's Host,
 * the client's address passed on, `Set-Cookie` passed back untouched, no
 * redirect followed. One difference: the app's own cookies, its sealed session
 * and its sign-in transaction, are not sent to the auth server, which has no
 * use for them.
 */
export async function forwardFrontendApi(request: Request, options: FrontendApiForward): Promise<Response | null> {
  const url = new URL(request.url);
  const prefix = `${options.basePath}${FRONTEND_API_PREFIX}`;
  if (!isUnder(url.pathname, prefix)) return null;

  const origin = new URL(options.issuer).origin;
  // Resolved through URL and checked again: a path that climbs out of the
  // frontend API reaches nothing else on the auth server.
  const upstream = new URL(`${url.pathname.slice(options.basePath.length)}${url.search}`, origin);
  if (upstream.origin !== origin || !isUnder(upstream.pathname, FRONTEND_API_PREFIX)) return null;

  const headers = upstreamHeaders(request);
  const cookie = withoutOwnCookies(request.headers.get("cookie"), options.ownCookie);
  if (cookie) {
    headers.set("cookie", cookie);
  } else {
    headers.delete("cookie");
  }

  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;

  try {
    const response = await options.fetch(upstream, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      ...(body ? { duplex: "half" } : {}),
    } as RequestInit);

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: downstreamHeaders(response),
    });
  } catch (error) {
    options.logger.warn(`[pontive] could not reach the auth server at ${origin}:`, error);

    return new Response("Bad Gateway", { status: 502 });
  }
}
