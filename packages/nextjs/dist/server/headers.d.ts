/**
 * What a proxy is allowed to change about the headers passing through it.
 *
 * Almost nothing, is the answer, and the exceptions are all cases where passing
 * a header on unchanged would be a lie about the hop it describes.
 */
/**
 * The headers to send upstream, given the ones that arrived.
 *
 * `cookie` is passed through untouched, which is the entire point of the
 * exercise: the browser attached it because the endpoints are on the app's own
 * origin, and this hop is what carries it to the server that can read it.
 */
export declare function upstreamHeaders(request: Request): Headers;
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
export declare function downstreamHeaders(response: Response): Headers;
