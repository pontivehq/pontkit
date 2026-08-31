/**
 * What a proxy is allowed to change about the headers passing through it.
 *
 * Almost nothing, is the answer, and the exceptions are all cases where passing
 * a header on unchanged would be a lie about the hop it describes.
 */

/**
 * Headers that describe the connection rather than the message (RFC 9110 §7.6.1).
 *
 * They belong to the hop they arrived on and mean nothing on the next one. The
 * one that actually bites is `transfer-encoding`: forwarded onto a body the
 * runtime has already dechunked, it describes an encoding that is no longer
 * there and the response is truncated or rejected.
 */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * The headers to send upstream, given the ones that arrived.
 *
 * `cookie` is passed through untouched, which is the entire point of the
 * exercise: the browser attached it because the endpoints are on the app's own
 * origin, and this hop is what carries it to the server that can read it.
 */
export function upstreamHeaders(request: Request): Headers {
  const headers = new Headers(request.headers);

  for (const name of HOP_BY_HOP) {
    headers.delete(name);
  }

  // Set from the upstream URL by the runtime. Carrying the app's own Host would
  // be worse than useless: the authorization server resolves which project it is
  // answering as from Host, so the app's hostname reaches it as "no such
  // project" — a CORS refusal and an empty issuer, with nothing saying why.
  headers.delete("host");

  // Recomputed from the body that is actually sent.
  headers.delete("content-length");

  // Left to the runtime. Requesting an encoding here and then handing the caller
  // a body the runtime has already decoded is how a proxy ends up serving
  // gzip-labelled plaintext.
  headers.delete("accept-encoding");

  const url = new URL(request.url);

  // The scheme the BROWSER used, which is the only one that matters to a cookie.
  // auth-api reads this and defaults to https when it is missing, so the case it
  // has to be right for is local development over http — where getting it wrong
  // mints an http:// issuer and every __Host- cookie is dropped on the floor.
  if (!headers.has("x-forwarded-proto")) {
    headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  }

  // Where the browser thinks it is. Nothing upstream routes on it — the point of
  // this proxy is that Host is the canonical auth host — but it is what makes a
  // proxied request identifiable in a log.
  if (!headers.has("x-forwarded-host")) {
    headers.set("x-forwarded-host", url.host);
  }

  headers.set("x-forwarded-for", forwardedFor(request));

  return headers;
}

/**
 * The client IP chain.
 *
 * Passed through rather than replaced. A proxy that sets this to its immediate
 * peer forwards the address of whatever CDN or load balancer sits in front of
 * it — so rate limiting and audit logs upstream see one address for every user,
 * which is worse than the header being absent. Clerk documents the same trap.
 *
 * Where nothing has set it, there is nothing honest to put: a Web `Request`
 * carries no socket address, and inventing one is the failure above. Callers
 * that can see the peer pass it in with `clientIp`.
 */
function forwardedFor(request: Request): string {
  const chain = request.headers.get("x-forwarded-for");
  const ip = request.headers.get("x-real-ip");

  if (chain) {
    return chain;
  }

  return ip ?? "";
}

/**
 * The headers to send back, given what the auth server answered with.
 *
 * `set-cookie` is the load-bearing one, in two ways. It is copied header by
 * header rather than through the bulk copy, because `new Headers(...)` folds
 * repeated headers into one comma-joined value — and a cookie with an `Expires`
 * date contains a comma, so the fold produces two cookies where the browser can
 * only parse one. That is the classic proxy bug, and it presents as a session
 * that works until the first rotation.
 *
 * And its attributes are passed on untouched. The server wrote the cookie with
 * no `Domain`, which makes it host-only — on THIS origin, because that is where
 * the browser thinks it came from. Rewriting or scoping it here would undo the
 * only thing this proxy exists to achieve.
 */
export function downstreamHeaders(response: Response): Headers {
  const headers = new Headers();

  // forEach rather than iteration, because this package's `lib` does not include
  // DOM.Iterable. It walks the same entries, and folds repeated headers the same
  // way — which is why set-cookie is skipped here and appended below.
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() !== "set-cookie") {
      headers.set(name, value);
    }
  });

  for (const name of HOP_BY_HOP) {
    headers.delete(name);
  }

  // The body handed on has already been decoded, so both of these now describe
  // something that is not true of it.
  headers.delete("content-encoding");
  headers.delete("content-length");

  for (const cookie of setCookies(response.headers)) {
    headers.append("set-cookie", cookie);
  }

  return headers;
}

/**
 * Every `set-cookie` as its own string.
 *
 * `getSetCookie` is the only API that can express this — everything else on
 * `Headers` joins repeated values — and it is present on every runtime this
 * proxy targets. The fallback is for the ones that are not: one joined value is
 * wrong for multiple cookies, but it is what the header already said, and the
 * common case of a single cookie survives it.
 */
function setCookies(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }

  const joined = headers.get("set-cookie");

  return joined ? [joined] : [];
}
