import { ApprovalError } from "./approval";
import type {
  AllowedDecision,
  BackgroundCall,
  DecisionHoldLine,
  Transactions,
  HeldCall,
  SettleLine,
} from "./transactions/transactions";
import { NoRouteTemplateError, queryArguments, routeTemplate, type DecisionCall } from "./transactions/call";
import { CallerError } from "./transactions/errors";
import { decisionErrorResponse, invalidRequestResponse } from "./transactions/respond";
import type { UsagePropertyValue } from "./management/usage";
import { PRINCIPAL_KEY, toMcpAuthInfo, type McpAuthInfo } from "./mcp-auth-info";
import {
  approvalResponse,
  BearerError,
  permissionApproval,
  type BearerOptions,
  type ToolCallsOptions,
  type PermissionRouteOptions,
  type Principal,
  type ResourceRef,
  type ResourceServer,
} from "./resource-server";

/**
 * Express (and plain Node `http`) adapters for a resource server from
 * `@pontive/server/resource-server`. Typed structurally, so neither
 * Express nor its types are a dependency.
 *
 * ```ts
 * app.use(wellKnown(rs));
 * app.post("/mcp", requireBearer(rs, { scopes: ["files:read"] }), (req, res) => {
 *   req.principal; // the verified Principal
 * });
 * ```
 *
 * `requireBearer` also sets `req.auth` to the MCP SDK's `AuthInfo`, which the
 * SDK's `StreamableHTTPServerTransport` hands to tools as `extra.authInfo`, so
 * an Express MCP server needs nothing else:
 *
 * ```ts
 * app.post("/mcp", requireBearer(rs), (req, res) => transport.handleRequest(req, res, req.body));
 * ```
 *
 * `requireToolScopes` after it holds each `tools/call` to the scopes that list
 * the tool. `requirePermission` holds a route to a permission, asking Pontive
 * when the token lists it in `approval_permissions` (pontive-spec 51 §10.1).
 * `requireAndConsume` and `requireAndHold` hold a paid route to one decision
 * (pontive-spec 56 §6.1).
 */

/** The part of an Express or Node request the adapters read. `requireBearer` sets `principal` and `auth`. */
export interface NodeRequestLike {
  method?: string;
  url?: string;
  /** Express's full path, when the middleware is mounted under a prefix. */
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  principal?: Principal;
  auth?: McpAuthInfo;
  /** Express's matched route: its `path` names a paid route's call. */
  route?: { path?: unknown };
  /** Express's path the router is mounted at. */
  baseUrl?: string;
  /** Express's path parameters, decoded. */
  params?: Record<string, unknown>;
}

/** The part of an Express or Node response the adapters write. */
export interface NodeResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string | Uint8Array): unknown;
}

export type NextFunction = (err?: unknown) => void;

async function send(response: Response, res: NodeResponseLike): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(response.body ? new Uint8Array(await response.arrayBuffer()) : undefined);
}

/**
 * Requires a valid bearer token with every scope in `options.scopes`. On
 * success it sets `req.principal` (and `req.auth`, the MCP SDK's `AuthInfo`
 * with the principal in `extra.principal`) and calls `next()`; otherwise it
 * answers the `401`/`403` itself.
 */
export function requireBearer(rs: ResourceServer, options?: BearerOptions) {
  return (req: NodeRequestLike, res: NodeResponseLike, next: NextFunction): void => {
    rs.verify(req, options).then(
      (principal) => {
        req.principal = principal;
        req.auth = toMcpAuthInfo(rs, principal);
        next();
      },
      (err: unknown) => {
        if (err instanceof BearerError) send(err.toResponse(), res).catch(next);
        else next(err);
      },
    );
  };
}

/**
 * Requires a valid bearer token (as `requireBearer`, whose `req.principal` and
 * `req.auth` it sets) that holds `permission`. A permission in the token's
 * `permissions` passes with no network call. One in its
 * `approval_permissions` needs a person's approval for this caller
 * (pontive-spec 51 §10.1): the action check is made with Pontive (`rs.authorizePermission`,
 * with `approvals` configured), and while approval is pending the answer is
 * `403` `{ "error": { "code": "approval_required", "approval_request_id", "approval_url", "retry_after" } }`
 * for the caller to show and retry. Neither is `403` `insufficient_permission`.
 *
 * ```ts
 * app.post("/invoices/:id/pay", express.json(), requirePermission(rs, "invoice_pay", {
 *   resource: (req) => ({ type: "invoice", id: req.params.id }),
 *   summary: (req) => `Pay invoice ${req.params.id}`,
 *   details: (req) => req.body,
 * }), handler);
 * ```
 */
export function requirePermission<R extends NodeRequestLike>(
  rs: ResourceServer,
  permission: string,
  options?: PermissionRouteOptions<R>,
) {
  return (req: R, res: NodeResponseLike, next: NextFunction): void => {
    (async () => {
      const principal = await rs.verify(req, options);
      req.principal = principal;
      req.auth = toMcpAuthInfo(rs, principal);
      await rs.authorizePermission(principal, permission, await permissionApproval(req, principal, permission, options));
    })().then(
      () => next(),
      (err: unknown) => {
        if (err instanceof BearerError || err instanceof ApprovalError) send(err.toResponse(), res).catch(next);
        else next(err);
      },
    );
  };
}

/**
 * Requires the token to hold a scope that lists each MCP tool the request
 * calls (pontive-spec 44 §12): every `tools/call` in the parsed JSON-RPC body
 * (`express.json()`), checked with `rs.authorizeToolCalls`. A refusal is a
 * `403` with `WWW-Authenticate: Bearer error="insufficient_scope",
 * scope="<the scopes listing the tool>"`, which an MCP client steps up from
 * before the transport sees the call. Any other message passes.
 *
 * It also runs the approval gate (pontive-spec 51 §10.2): a call to a tool
 * whose scope the token lists in `approval_scopes` is checked with Pontive
 * (`approvals` in the resource server's configuration). A refused single call
 * is answered with a JSON-RPC tool error naming the approval URL (HTTP `200`,
 * `isError: true`), a refused batch with the `403` approval answer. A call it
 * let through is not asked about again by `withToolScopes`.
 *
 * `requireToolScopes(rs, { approvals: "handler" })` tests scopes only and
 * leaves the gate to `withToolScopes`, which can send a client that declared
 * URL-mode elicitation the approval page and retry; use it only with
 * `withToolScopes`, or approval rules go unenforced.
 *
 * Mount it after `requireBearer` (or the MCP SDK's `requireBearerAuth` with
 * Pontive's verifier), whose principal it reads:
 *
 * ```ts
 * app.post("/mcp", requireBearer(rs), requireToolScopes(rs), handler);
 * ```
 */
export function requireToolScopes(rs: ResourceServer, options?: ToolCallsOptions) {
  return (req: NodeRequestLike & { body?: unknown }, res: NodeResponseLike, next: NextFunction): void => {
    const principal = req.principal ?? (req.auth?.extra?.[PRINCIPAL_KEY] as Principal | undefined);
    if (!principal) {
      next(new Error("pontive: requireToolScopes needs requireBearer (or requireBearerAuth) before it"));
      return;
    }
    if (req.body === undefined && req.method === "POST") {
      next(new Error("pontive: requireToolScopes needs the parsed JSON body (express.json() before it)"));
      return;
    }
    rs.authorizeToolCalls(principal, req.body, options).then(
      () => next(),
      (err: unknown) => {
        if (err instanceof BearerError) send(err.toResponse(), res).catch(next);
        else if (err instanceof ApprovalError) send(approvalResponse(req.body, err), res).catch(next);
        else next(err);
      },
    );
  };
}

// --- transactions (pontive-spec 56 §6.1) ------------------------------------------------------------

/** `pontive.transactions`, or anything with its two calls. */
export type TransactionsClient = Pick<Transactions, "requireAndConsume" | "requireAndHold">;

/** A value read from the request and the verified principal. */
export type FromRequest<R, T> = (request: R, principal: Principal) => T | Promise<T>;

/** What both decision middlewares take: the bearer options, and the decision's. */
export interface DecisionRouteOptions<R> extends BearerOptions {
  /** `pontive.transactions`, from a `Pontive` client with a `decision` key. */
  transactions: TransactionsClient;
  /** The customer's permission key. */
  permission: string;
  /** The object the permission is checked on. */
  resource: FromRequest<R, ResourceRef>;
  /**
   * The call's transaction id, one per call and stable across its retries:
   * the caller's `Idempotency-Key`, say. A request without one is answered
   * `400 transaction_id_required`.
   */
  transactionId: FromRequest<R, string | undefined>;
  /**
   * The call the decision pays for, whose digest every decision sends as
   * `call_digest`, so a replay of the transaction id for another call is
   * refused (pontive-spec 56 §5.1, 58 §12 finding 1). Default: the route's,
   * named by the request's method and the Express route path it matched,
   * mount path first, written as a template, `POST /v1/invoices/{id}/pay`,
   * with its path parameters and its query, read as form-urlencoded, as
   * arguments. Give `arguments` to bind a replay to more of the call, such as
   * its body; a `name` for a route matched by no path string, which is
   * otherwise passed to `next` as `NoRouteTemplateError`.
   */
  call?: FromRequest<R, Partial<DecisionCall> | undefined>;
  /** What an approver reads, where an approval rule gates the call. */
  summary?: FromRequest<R, string | undefined>;
  /** The call's details, digested to bind a one-call approval (read the parsed body: `express.json()` first). */
  details?: FromRequest<R, unknown>;
  /** The `cus_` id of the Customer that pays. Default: the token's organization's. */
  customerId?: FromRequest<R, string | undefined>;
  /** Milliseconds within which `consume_busy` is retried. Default 10 000. */
  deadline?: number;
  /** Told when a settle, a release or usage owed is given up. Default: a warning. */
  onBackgroundError?: (err: unknown, call: BackgroundCall) => void;
  /**
   * Where a call refused `invalid_request` is logged, with the error its
   * caller is never sent. Default: the resource server's logger.
   */
  logger?: Pick<Console, "warn">;
}

/**
 * An error a function of the options threw while reading the request: the
 * call cannot be decided as sent. Kept apart from the decision's own errors
 * so the middleware answers it `400 invalid_request`.
 */
class Unbuilt {
  constructor(readonly err: unknown) {}
}

/** `read`'s value, or an {@link Unbuilt} holding what it threw. */
async function building<T>(read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw new Unbuilt(err);
  }
}

/** `requireAndConsume`'s options. */
export interface ConsumeRouteOptions<R> extends DecisionRouteOptions<R> {
  feature: string;
  /** A decimal, or read from the request; 1 when unset. */
  quantity?: number | string | FromRequest<R, number | string | undefined>;
  eventType?: string;
  properties?: FromRequest<R, Record<string, UsagePropertyValue> | undefined>;
}

/** `requireAndHold`'s options. */
export interface HoldRouteOptions<R> extends DecisionRouteOptions<R> {
  /** Each line's worst case, or read from the request. */
  lines: DecisionHoldLine[] | FromRequest<R, DecisionHoldLine[]>;
  /** Seconds, 30 to 3600. Default 600. */
  holdTtl?: number;
  estimateMargin?: number | string;
}

/** A response with Express's `locals`, where the middlewares put the decision and read the usage. */
export interface DecisionResponseLike extends NodeResponseLike {
  locals?: Record<string, unknown>;
}

/** A response whose end the hold middleware hears, to settle or release. */
export interface HeldResponseLike extends DecisionResponseLike {
  on(event: "finish" | "close", listener: () => void): unknown;
}

async function decisionOptions<R extends NodeRequestLike>(req: R, principal: Principal, options: DecisionRouteOptions<R>) {
  const [resource, transactionId, call, summary, details, customerId] = await building(() =>
    Promise.all([
      options.resource(req, principal),
      options.transactionId(req, principal),
      options.call?.(req, principal),
      options.summary?.(req, principal),
      options.details?.(req, principal),
      options.customerId?.(req, principal),
    ]),
  );
  const approval = summary !== undefined || details !== undefined ? { ...(summary ? { summary } : {}), ...(details !== undefined ? { details } : {}) } : undefined;
  return {
    permission: options.permission,
    resource,
    transactionId: transactionId ?? "",
    call: requestCall(req, call),
    ...(approval ? { approval } : {}),
    ...(customerId ? { customerId } : {}),
    ...(options.deadline !== undefined ? { deadline: options.deadline } : {}),
    ...(options.onBackgroundError ? { onBackgroundError: options.onBackgroundError } : {}),
  };
}

/**
 * The call an Express request makes by its route, as `requireAndConsume` and
 * `requireAndHold` name it by default (pontive-spec 56 §5.1): its `name` the
 * request's method in uppercase and the route path it matched, mount path
 * first, as a template, `POST /v1/invoices/{id}/pay`; its `arguments` its
 * path parameters, as Express decoded them, and its query, read as
 * form-urlencoded, never by Express's `qs`:
 * `{ "path": { "id": "INV-0042" }, "query": { "expand": ["lines"] } }`.
 * `given` fills in either. A route matched by no path string, a `RegExp`
 * or an array, has no template: without a `name` given it throws
 * `NoRouteTemplateError`. Express gives a router's mount path as matched, so
 * under `app.use("/orgs/:org", router)` the name holds the org's value, not
 * `{org}`: give `name` to write it as a template.
 *
 * To bind a replay to the body too:
 *
 * ```ts
 * call: (req) => {
 *   const { name, arguments: args } = requestCall(req);
 *   return { name, arguments: { ...(args as object), body: req.body } };
 * },
 * ```
 */
export function requestCall(req: NodeRequestLike, given?: Partial<DecisionCall>): DecisionCall {
  if (given?.name && given.arguments !== undefined) return { name: given.name, arguments: given.arguments };
  const route = typeof req.route?.path === "string" ? routeTemplate(`${req.baseUrl ?? ""}${req.route.path}`) : undefined;
  let name = given?.name;
  if (!name) {
    if (!route) throw new NoRouteTemplateError();
    name = `${(req.method ?? "GET").toUpperCase()} ${route.template}`;
  }
  if (given?.arguments !== undefined) return { name, arguments: given.arguments };
  const params = req.params ?? {};
  // Express decoded them; a wildcard's segments are an array in Express 5.
  const value = (v: unknown) => (Array.isArray(v) ? v.map(String).join("/") : v === undefined || v === null ? "" : String(v));
  const path = new Map((route ? route.names : Object.keys(params)).map((n) => [n, value(params[n])]));
  return { name, arguments: { path: Object.fromEntries(path), query: queryArguments(req.originalUrl ?? req.url ?? "") } };
}

function decided<R extends NodeRequestLike, S extends NodeResponseLike>(
  rs: ResourceServer,
  options: BearerOptions & { logger?: Pick<Console, "warn"> },
  decide: (req: R, res: S, principal: Principal) => Promise<void>,
) {
  const logger = options.logger ?? rs.logger;
  const bearer: BearerOptions = options.scopes ? { scopes: options.scopes } : {};
  return (req: R, res: S, next: NextFunction): void => {
    (async () => {
      const principal = await rs.verify(req, bearer);
      req.principal = principal;
      req.auth = toMcpAuthInfo(rs, principal);
      await decide(req, res, principal);
    })().then(
      () => next(),
      (err: unknown) => {
        let response: Response | undefined;
        if (err instanceof Unbuilt) {
          // A function of the options could not read the request: 400, its CallerError's message or the same words.
          logger.warn("[pontive] a paid call could not be decided as sent; it is refused invalid_request:", err.err);
          response = invalidRequestResponse(err.err);
        } else if (err instanceof BearerError) {
          response = err.toResponse();
        } else {
          if (err instanceof CallerError) logger.warn("[pontive] a paid call could not be decided as sent; it is refused invalid_request:", err);
          response = decisionErrorResponse(err, rs.metadataUrl);
        }
        if (response) send(response, res).catch(next);
        else next(err);
      },
    );
  };
}

/**
 * Holds a paid route to one decision (pontive-spec 56 §6.1): a valid bearer
 * token with `scopes` (as `requireBearer`, whose `req.principal` and
 * `req.auth` it sets), then `pontive.transactions.requireAndConsume`, which
 * decides the permission and consumes `quantity` of `feature` together. The
 * allowed decision is `res.locals.decision`. A refusal is answered here:
 * `403 insufficient_permission`, the `403` approval answer, `402` with the
 * entitlement's `reason` and `limit`, `429 consume_busy` after the retries,
 * `503` when Pontive cannot decide, `400 transaction_id_required`, and `422`
 * `idempotency_key_reused` or `idempotency_key_exhausted` for a transaction
 * id billing will not replay.
 *
 * A call its caller can fix is `400 invalid_request` with a `message`
 * saying what to change, a `CallerError`'s: a transaction id that is not 1
 * to 128 printable ASCII characters, or details RFC 8785 cannot
 * canonicalize. An error a function of the options throws, `resource`,
 * `transactionId` and the rest, is `400 invalid_request` too: its message
 * when it is a `CallerError`, so throw one to tell the caller what to change,
 * and otherwise "The call could not be decided as sent.". Each is logged to
 * `logger`, and no answer carries an error's text. Any other error goes to
 * `next(err)`.
 *
 * The decision pays for the route's call (`call`): by default the request's
 * method and the route path it matched, as a template, and its path
 * parameters and query, `POST /invoices/{id}/pay`, sent as `call_digest`, so
 * a replay of the `Idempotency-Key` with another invoice id is refused.
 *
 * ```ts
 * app.post("/invoices/:id/pay", express.json(), requireAndConsume(rs, {
 *   transactions: pontive.transactions,
 *   permission: "invoice_pay",
 *   resource: (req) => ({ type: "invoice", id: req.params.id }),
 *   feature: "ai_credits", quantity: 12,
 *   transactionId: (req) => req.get("Idempotency-Key"),
 *   summary: (req) => `Pay invoice ${req.params.id}`, details: (req) => req.body,
 * }), handler);
 * ```
 */
export function requireAndConsume<R extends NodeRequestLike, S extends DecisionResponseLike = DecisionResponseLike>(
  rs: ResourceServer,
  options: ConsumeRouteOptions<R>,
) {
  return decided<R, S>(rs, options, async (req, res, principal) => {
    const [common, quantity, properties] = await Promise.all([
      decisionOptions(req, principal, options),
      building(() => (typeof options.quantity === "function" ? options.quantity(req, principal) : options.quantity)),
      building(() => options.properties?.(req, principal)),
    ]);
    const decision: AllowedDecision = await options.transactions.requireAndConsume(principal, {
      ...common,
      feature: options.feature,
      ...(quantity !== undefined ? { quantity } : {}),
      ...(options.eventType ? { eventType: options.eventType } : {}),
      ...(properties ? { properties } : {}),
    });
    if (res.locals) res.locals.decision = decision;
  });
}

/**
 * Holds a route priced after it runs to one decision (pontive-spec 56 §6.1;
 * 57 §7.5): as {@link requireAndConsume}, but in `hold` mode, holding the
 * worst case of `lines`. The handle is `res.locals.hold` and the decision
 * `res.locals.decision`. When the response ends:
 *
 * - **usage reported:** the handler set `res.locals.usage` to the actual
 *   lines (`[{ feature, quantity }]`), which are settled;
 * - **no usage reported,** a `2xx` or `3xx`: the held lines are settled as
 *   they are;
 * - **the handler failed,** a `4xx` or `5xx` with no usage: the hold is
 *   released, and records nothing;
 * - **the connection closed first,** with no usage: the hold is left to
 *   expire at its held amounts, as a call that may still have acted.
 *
 * The settle or release is sent in the background; a handler may call
 * `res.locals.hold.settle(lines)` itself, and only the first counts.
 */
export function requireAndHold<R extends NodeRequestLike, S extends HeldResponseLike = HeldResponseLike>(
  rs: ResourceServer,
  options: HoldRouteOptions<R>,
) {
  return decided<R, S>(rs, options, async (req, res, principal) => {
    const [common, lines] = await Promise.all([
      decisionOptions(req, principal, options),
      building(() => (typeof options.lines === "function" ? options.lines(req, principal) : options.lines)),
    ]);
    const held: HeldCall = await options.transactions.requireAndHold(principal, {
      ...common,
      lines,
      ...(options.holdTtl !== undefined ? { holdTtl: options.holdTtl } : {}),
      ...(options.estimateMargin !== undefined ? { estimateMargin: options.estimateMargin } : {}),
    });
    if (res.locals) {
      res.locals.decision = held.decision;
      res.locals.hold = held;
    }
    let finished = false;
    const end = () => {
      if (held.closed) return;
      const usage = res.locals?.usage;
      if (Array.isArray(usage)) void held.settle(usage as SettleLine[]);
      else if (!finished) return; // Closed before the response was sent: the hold expires at its held amounts.
      else if (res.statusCode < 400) void held.settle(lines.map(settledAsHeld));
      else void held.release();
    };
    res.on("finish", () => {
      finished = true;
      end();
    });
    res.on("close", end);
  });
}

/** A held line, settled at what was held. */
function settledAsHeld(line: DecisionHoldLine): SettleLine {
  return { feature: line.feature, quantity: line.quantity, ...(line.properties ? { properties: line.properties } : {}) };
}

/**
 * Serves the protected resource metadata (both paths, with CORS preflight) and,
 * when the proxy is on, the authorization server metadata. Every other request
 * passes through to `next()`.
 */
export function wellKnown(rs: ResourceServer) {
  return (req: NodeRequestLike, res: NodeResponseLike, next: NextFunction): void => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    // Only the path and the headers matter here, so the origin is a placeholder.
    const request = new Request(new URL(req.originalUrl ?? req.url ?? "/", "http://localhost"), {
      method: req.method ?? "GET",
      headers,
    });

    rs.handleWellKnown(request).then(
      (response) => (response ? send(response, res) : next()),
      (err: unknown) => next(err),
    ).catch(next);
  };
}
