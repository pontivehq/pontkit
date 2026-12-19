import { approvalDigest, canonicalJson, NumberOutOfRangeError } from "../approval";
import { CALLER_MESSAGES, CallerError, TransactionIdRequiredError, transactionIdProblem } from "./errors";

/**
 * The call a decision pays for (pontive-spec 56 §5.1, 58 §12 finding 1):
 * every decision sends its digest as `call_digest`, so a replay of a
 * transaction id must be the same call, or billing refuses it
 * `idempotency_key_reused`; and billing replays a call at most 3 times within
 * 24 hours, then refuses it `idempotency_key_exhausted` (56 §5.5).
 *
 * The digest is `sha256:` and the lowercase hex SHA-256 of the RFC 8785
 * canonical JSON of `{ "call": name, "arguments": arguments }`, canonicalized
 * as an approval's details digest is (pontive-spec 51 §6.2;
 * {@link canonicalJson}). Every Pontive server SDK and Pontive Tollgate digest
 * the same call to the same value; `testdata/call-digest-vectors.json` holds
 * the shared vectors.
 */
export interface DecisionCall {
  /**
   * A tool's name, `pay_invoice`; or a route's method in uppercase, a space,
   * and its path template from the server's root with each path parameter
   * written `{name}`: `POST /v1/invoices/{id}/pay` ({@link routeCall}).
   */
  name: string;
  /**
   * A tool's arguments as sent, every member kept; or a route's details, by
   * default its path parameters and query ({@link routeCall}). Undefined and
   * null digest as `{}`.
   */
  arguments?: unknown;
}

/**
 * The argument a paid MCP tool call carries its idempotency key in: a paid
 * tool's transaction id when the tool's map gives none (pontive-spec 56
 * §6.2, 58 §12 finding 3). Declare it in a paid tool's input schema, a
 * string, so a client can repeat a call it lost the answer to without paying
 * twice.
 */
export const IDEMPOTENCY_KEY_ARGUMENT = "idempotency_key";

/** The object a call's digest canonicalizes: `{ "call", "arguments" }`, null or absent arguments as `{}`. */
function callDocument(call: DecisionCall): { call: string; arguments: unknown } {
  if (typeof call?.name !== "string" || !call.name) {
    throw new TypeError("pontive: call.name is required: the tool's name, or the route's method and path template");
  }
  return { call: call.name, arguments: call.arguments === undefined || call.arguments === null ? {} : call.arguments };
}

/** The canonical JSON text a call's digest hashes: RFC 8785, as {@link canonicalJson} writes it. */
export function canonicalCall(call: DecisionCall): string {
  return canonicalJson(callDocument(call));
}

/**
 * The call's `call_digest`: `sha256:` and the lowercase hex SHA-256 of its
 * canonical JSON ({@link canonicalCall}). Rejects with a `TypeError` a call
 * without a name, or arguments with no JSON form: a {@link CallerError} for
 * a number outside an IEEE 754 double, which arguments as sent may hold, the
 * caller's to fix; a plain `TypeError` for a bigint, the server's.
 */
export async function callDigest(call: DecisionCall): Promise<string> {
  const document = callDocument(call);
  try {
    return await approvalDigest(document);
  } catch (err) {
    if (err instanceof NumberOutOfRangeError) throw new CallerError(CALLER_MESSAGES.argumentsCanonical, { cause: err });
    throw err;
  }
}

// --- routes ----------------------------------------------------------------------------------------

/** One piece of a route's path: literal text, or a path parameter. */
type RoutePart = { text: string } | { param: string; rest: boolean };

/** A route's path, parsed. @internal */
export interface ParsedRoute {
  /** The template, each path parameter written `{name}`: `/v1/invoices/{id}/pay`. */
  template: string;
  /** The path parameters' names, in order. */
  names: string[];
  parts: RoutePart[];
}

const NAME = /^[A-Za-z_$][\w$]*/;
/** A path parameter in the template's own form: {name}, Go's {name...}, or {$}. */
const OWN = /\{(?:[A-Za-z_$][\w$]*(?:\.\.\.)?|\$)\}/;

/**
 * A route's path as a template: each path parameter written `{name}`, as
 * OpenAPI, Go's `http.ServeMux` and Pontive Tollgate's map write it. Reads
 * Express's forms, `/v1/invoices/:id/pay`, Express 4's `:id?`, `:id(\\d+)`
 * and `*`, and Express 5's `*splat` and `{…}` optional groups, whose braces
 * are dropped; and the template's own form, `{id}`, with Go's `{name...}`
 * written `{name}` and `{$}` dropped. A wildcard matches the rest of the
 * path. Express 4's bare `*` is its parameter `0`.
 */
export function routeTemplate(path: string): ParsedRoute {
  const parts: RoutePart[] = [];
  let text = "";
  let unnamed = 0;
  const param = (name: string, rest: boolean) => {
    if (text) parts.push({ text });
    text = "";
    parts.push({ param: name, rest });
  };
  // A path naming a parameter {name} is a template already: its ':' and '*' are text, as in /v1/jobs/{id}:cancel.
  const templateForm = OWN.test(path);
  for (let i = 0; i < path.length; ) {
    const c = path[i]!;
    if (templateForm && c !== "{") {
      text += c;
      i++;
    } else if (c === "\\" && i + 1 < path.length) {
      text += path[i + 1];
      i += 2;
    } else if (c === ":" || c === "*") {
      const quoted = path[i + 1] === '"' ? /^"((?:[^"\\]|\\.)*)"/.exec(path.slice(i + 1)) : null;
      const named = quoted ? null : NAME.exec(path.slice(i + 1));
      if (quoted || named) {
        const name = quoted ? quoted[1]!.replace(/\\(.)/g, "$1") : named![0];
        i += 1 + (quoted ?? named)![0].length;
        let rest = c === "*";
        // Express 4: a parameter's own pattern, then a modifier.
        if (path[i] === "(") i = skipGroup(path, i);
        if (path[i] === "?" || path[i] === "+" || path[i] === "*") {
          rest ||= path[i] !== "?";
          i++;
        }
        param(name, rest);
      } else if (c === "*") {
        // Express 4's unnamed wildcard, req.params[0] and on.
        param(String(unnamed++), true);
        i++;
      } else {
        text += c;
        i++;
      }
    } else if (c === "(") {
      // Express 4's unnamed group: a parameter numbered as Express numbers it.
      i = skipGroup(path, i);
      param(String(unnamed++), false);
    } else if (c === "{") {
      const close = path.indexOf("}", i);
      const inner = close < 0 ? "" : path.slice(i + 1, close);
      const own = /^([A-Za-z_$][\w$]*|\$)(\.\.\.)?$/.exec(inner);
      if (own) {
        // The template's own form: {name}, {name...}, and {$}, which matches the end and is dropped.
        if (own[1] !== "$") param(own[1]!, own[2] !== undefined);
        i = close + 1;
      } else {
        // Express 5's optional group: its braces go, its contents stay.
        i++;
      }
    } else if (c === "}") {
      i++;
    } else {
      text += c;
      i++;
    }
  }
  if (text) parts.push({ text });
  const names = parts.flatMap((p) => ("param" in p ? [p.param] : []));
  const template = parts.map((p) => ("param" in p ? `{${p.param}}` : p.text)).join("");
  return { template, names, parts };
}

/** The index after a balanced `(…)` group that starts at `start`. */
function skipGroup(path: string, start: number): number {
  let depth = 0;
  for (let i = start; i < path.length; i++) {
    if (path[i] === "\\") i++;
    else if (path[i] === "(") depth++;
    else if (path[i] === ")" && --depth === 0) return i + 1;
  }
  return path.length;
}

/**
 * The query of a request target, decoded as `application/x-www-form-urlencoded`
 * ({@link URLSearchParams}): `+` is a space, a name with no `=` or an empty
 * value is kept as `""`, and each name's values are in the order they came.
 * Never Express's `req.query`, which `qs` reads otherwise.
 */
export function queryArguments(target: string): Record<string, string[]> {
  const at = target.indexOf("?");
  const raw = at < 0 ? "" : target.slice(at + 1).split("#", 1)[0]!;
  const query = new Map<string, string[]>();
  for (const [name, value] of new URLSearchParams(raw)) {
    const values = query.get(name);
    if (values) values.push(value);
    else query.set(name, [value]);
  }
  return Object.fromEntries(query);
}

/** The path parameters of `target` by `route`, each percent-decoded; a target the route does not match is a `TypeError`. */
function matchPath(route: ParsedRoute, target: string): Record<string, string> {
  const path = target.split(/[?#]/, 1)[0]!;
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = route.parts.map((p) => ("param" in p ? (p.rest ? "(.*)" : "([^/]+)") : escape(p.text))).join("");
  const match = new RegExp(`^${pattern}$`).exec(path);
  if (!match) throw new TypeError(`pontive: the request path ${path} does not match the route ${route.template}`);
  const values = new Map<string, string>();
  route.names.forEach((name, i) => {
    try {
      values.set(name, decodeURIComponent(match[i + 1]!));
    } catch {
      throw new TypeError(`pontive: the path parameter ${name} does not decode`);
    }
  });
  return Object.fromEntries(values);
}

/**
 * The call an HTTP request makes by its route, as every decision of a paid
 * route digests it by default: its `name` the request's method in uppercase,
 * a space and the route's path template from the server's root
 * ({@link routeTemplate}), `POST /v1/invoices/{id}/pay`; its `arguments`
 * `{ "path": { name: value }, "query": { name: [values] } }`, each path
 * parameter decoded and the query decoded by {@link queryArguments}, both
 * members always there, `{}` when empty.
 *
 * `target` is the request's path and query from the server's root,
 * `/v1/invoices/INV-0042/pay?expand=lines`, or its full URL. The path
 * parameters are `params` when given, as a router decoded them (Express's
 * `req.params`: a wildcard's segments are joined by `/`), else matched from
 * `target` by the template.
 *
 * Digest more of the call, such as its body, with a {@link DecisionCall} of
 * your own: `{ name: call.name, arguments: { ...call.arguments, body } }`.
 */
export function routeCall(method: string, path: string, target: string, params?: Record<string, unknown>): DecisionCall {
  const route = routeTemplate(path);
  const pathTarget = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "") || "/" : target;
  let values: Record<string, string>;
  if (params) {
    const given = new Map<string, string>();
    for (const name of route.names) {
      const v = params[name];
      given.set(name, Array.isArray(v) ? v.map(String).join("/") : v === undefined || v === null ? "" : String(v));
    }
    values = Object.fromEntries(given);
  } else {
    values = matchPath(route, pathTarget);
  }
  return {
    name: `${method.toUpperCase()} ${route.template}`,
    arguments: { path: values, query: queryArguments(pathTarget) },
  };
}

/**
 * A paid route whose call cannot be named: it was not matched by a route
 * path string, so its path template is unknown. Give the call's `name` in
 * the middleware's `call` option. The Express middlewares pass it to
 * `next(err)`, a `500`: it is the server's to fix, not the caller's.
 */
export class NoRouteTemplateError extends Error {
  readonly code = "no_route_template";

  constructor() {
    super("pontive: the request matched no route path string, so its path template is unknown: give the call's name in the middleware's call option");
    this.name = "NoRouteTemplateError";
  }
}

// --- MCP tools -------------------------------------------------------------------------------------

/**
 * A paid MCP tool call's transaction id, in the order pontive-spec 56 §6.2
 * and 58 D7 decide: `mapped`, the one the tool's map gives, when it is not
 * empty; else the call's `idempotency_key` argument
 * ({@link IDEMPOTENCY_KEY_ARGUMENT}) when it is a string that is not empty,
 * any other value read as none; else {@link sessionTransactionId}, from the
 * MCP session id and the JSON-RPC request id, stable across the transport's
 * retries of one call. A stateless server, as MCP 2026-07-28 is served, has
 * no session id, so a call with neither of the first two throws
 * {@link TransactionIdRequiredError}, and is not run.
 *
 * A transaction id read from the argument, or made from the session, that
 * is not 1 to 128 printable ASCII characters, such as one a long JSON-RPC
 * request id makes, is the caller's to fix: a {@link CallerError}, "the
 * call's transaction id is invalid; call again with an idempotency_key
 * argument of 1 to 128 printable ASCII characters". `mapped` is returned as
 * it is: the decision refuses one out of bounds.
 */
export async function toolTransactionId(
  mapped: string | undefined,
  args: unknown,
  sessionId: string | undefined,
  requestId: string | number | null | undefined,
): Promise<string> {
  if (typeof mapped === "string" && mapped) return mapped;
  const key =
    args && typeof args === "object" && !Array.isArray(args) && Object.prototype.hasOwnProperty.call(args, IDEMPOTENCY_KEY_ARGUMENT)
      ? (args as Record<string, unknown>)[IDEMPOTENCY_KEY_ARGUMENT]
      : undefined;
  let id: string;
  let from = `the ${IDEMPOTENCY_KEY_ARGUMENT} argument`;
  if (typeof key === "string" && key) {
    id = key;
  } else {
    try {
      id = await sessionTransactionId(sessionId, requestId);
    } catch (err) {
      if (!(err instanceof TransactionIdRequiredError)) throw err;
      throw new TransactionIdRequiredError(
        `pontive: the tool call has no transaction id: its map gives none, it has no ${IDEMPOTENCY_KEY_ARGUMENT} argument, and there is no MCP session id and JSON-RPC request id`,
      );
    }
    from = "the transaction id made from the MCP session id and the JSON-RPC request id";
  }
  const problem = transactionIdProblem(id);
  if (problem) throw new CallerError(CALLER_MESSAGES.idempotencyKey, { cause: new TypeError(`${from}: ${problem}`) });
  return id;
}

/**
 * A paid MCP tool call's transaction id when neither the tool's map nor the
 * call's `idempotency_key` argument gives one (pontive-spec 56 §6.2, 58 D7):
 * `{h}:{id}`, `h` the first 32 lowercase hex characters of the SHA-256 of the
 * MCP session id's UTF-8 bytes, and `id` the JSON-RPC request id, a string's
 * value or a number as sent. MCP bounds no session id, agentgateway's run to
 * 228 characters, and a transaction id holds at most 128, so the session id
 * is hashed whatever its length. The same call on the same session is the
 * same id on every retry, in every Pontive SDK and in Pontive Tollgate.
 *
 * The MCP SDK hands the request id decoded, so a number is written as
 * JavaScript writes it: `17` for an id sent `17`, or `17.0`.
 *
 * No session id, as on a stateless server, or no request id, or a null one,
 * throws {@link TransactionIdRequiredError}.
 */
export async function sessionTransactionId(sessionId: string | undefined, requestId: string | number | null | undefined): Promise<string> {
  if (!sessionId) throw new TransactionIdRequiredError("pontive: the tool call has no transaction id: there is no MCP session id");
  if (typeof requestId !== "string" && typeof requestId !== "number") {
    throw new TransactionIdRequiredError("pontive: the tool call has no transaction id: the call has no JSON-RPC request id");
  }
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sessionId)));
  const h = [...sum.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${h}:${requestId}`;
}
