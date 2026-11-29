import { PRINCIPAL_KEY, toMcpAuthInfo, type McpAuthInfo } from "./mcp-auth-info";
import { BearerError, type BearerOptions, type Principal, type ResourceServer } from "./resource-server";

/**
 * Express (and plain Node `http`) adapters for a resource server from
 * `@pontive/pontkit-server/resource-server`. Typed structurally, so neither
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
 * the tool.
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
 * Requires the token to hold a scope that lists each MCP tool the request
 * calls (pontive-spec 44 §12): every `tools/call` in the parsed JSON-RPC body
 * (`express.json()`), checked with `rs.authorizeToolCalls`. A refusal is a
 * `403` with `WWW-Authenticate: Bearer error="insufficient_scope",
 * scope="<the scopes listing the tool>"`, which an MCP client steps up from
 * before the transport sees the call. Any other message passes.
 *
 * Mount it after `requireBearer` (or the MCP SDK's `requireBearerAuth` with
 * Pontive's verifier), whose principal it reads:
 *
 * ```ts
 * app.post("/mcp", requireBearer(rs), requireToolScopes(rs), handler);
 * ```
 */
export function requireToolScopes(rs: ResourceServer) {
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
    rs.authorizeToolCalls(principal, req.body).then(
      () => next(),
      (err: unknown) => {
        if (err instanceof BearerError) send(err.toResponse(), res).catch(next);
        else next(err);
      },
    );
  };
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
