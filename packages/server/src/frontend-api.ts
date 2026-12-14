import { basicCredentials } from "./oidc";
import {
  CLIENT_IP_HEADER,
  FORWARDER_AUTHORIZATION_HEADER,
  clientAddress,
  downstreamHeaders,
  upstreamHeaders,
} from "./proxy-headers";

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
  /**
   * The app's credentials, and how many proxies stand in front of this server:
   * with them the forwarder names the user's address and vouches for it
   * (pontive-spec 52 §14.4).
   */
  vouch: { clientId: string; clientSecret: string; proxyHops: number };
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
 * redirect followed. Two differences. The app's own cookies, its sealed session
 * and its sign-in transaction, are not sent to the auth server, which has no
 * use for them. And the app vouches for its user's address with its
 * credentials, so the auth server's brute-force protection, audit log and
 * sessions see the user rather than this server, every user of which would
 * otherwise share its one outbound address (pontive-spec 52 §14.4).
 */
export async function forwardFrontendApi(
  request: Request,
  options: FrontendApiForward,
  /** The body to send in place of the request's: a start the SDK has bound to its authorization request. */
  bodyOverride?: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  const prefix = `${options.basePath}${FRONTEND_API_PREFIX}`;
  if (!isUnder(url.pathname, prefix)) return null;

  const origin = new URL(options.issuer).origin;
  // Resolved through URL and checked again: a path that climbs out of the
  // frontend API reaches nothing else on the auth server.
  const upstream = new URL(`${url.pathname.slice(options.basePath.length)}${url.search}`, origin);
  if (upstream.origin !== origin || !isUnder(upstream.pathname, FRONTEND_API_PREFIX)) return null;

  const headers = upstreamHeaders(request);

  const address = clientAddress(request, options.vouch.proxyHops);
  if (address) {
    headers.set(CLIENT_IP_HEADER, address);
    headers.set(FORWARDER_AUTHORIZATION_HEADER, basicCredentials(options.vouch.clientId, options.vouch.clientSecret));
  }
  const cookie = withoutOwnCookies(request.headers.get("cookie"), options.ownCookie);
  if (cookie) {
    headers.set("cookie", cookie);
  } else {
    headers.delete("cookie");
  }

  const body = bodyOverride ?? (request.method === "GET" || request.method === "HEAD" ? undefined : request.body);

  try {
    const response = await options.fetch(upstream, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      ...(body && typeof body !== "string" ? { duplex: "half" } : {}),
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
