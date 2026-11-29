import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

import { PRINCIPAL_KEY, toMcpAuthInfo } from "./mcp-auth-info";
import { BearerError, type BearerOptions, type Principal, type ResourceServer } from "./resource-server";

/**
 * The MCP TypeScript SDK's bearer-auth verifier, over a resource server from
 * `@pontive/pontkit-server/resource-server`. The only entry that imports
 * `@modelcontextprotocol/sdk`, an optional peer dependency.
 *
 * ```ts
 * import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
 *
 * app.use(wellKnown(rs)); // from @pontive/pontkit-server/resource-server/express
 * app.post("/mcp", requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] })), handler);
 * // in a tool: principalOf(extra.authInfo)
 * ```
 *
 * Per tool (pontive-spec 44 §12): `requireToolScopes(rs)` (Express entry)
 * refuses a `tools/call` at the HTTP layer with a `403` the client steps up
 * from, and `withToolScopes(server, rs)` holds every tool handler to the same
 * rule inside the server.
 */

export { PRINCIPAL_KEY };

/**
 * The SDK's `AuthInfo` for a verified principal, with the principal in
 * `extra.principal`. For a Web-standard transport:
 * `transport.handleRequest(request, { authInfo: authInfo(rs, principal) })`.
 */
export function authInfo(rs: ResourceServer, principal: Principal): AuthInfo {
  return toMcpAuthInfo(rs, principal);
}

/**
 * A verifier for the SDK's `requireBearerAuth`: it returns `AuthInfo` with the
 * principal in `extra.principal`, and throws the SDK's `InvalidTokenError` (a
 * `401`) or `InsufficientScopeError` (a `403`) when the token fails or lacks
 * one of `options.scopes`.
 */
export function tokenVerifier(rs: ResourceServer, options?: BearerOptions): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        return authInfo(rs, await rs.verifyToken(token, options));
      } catch (err) {
        if (err instanceof BearerError) {
          if (err.status === 403) throw new InsufficientScopeError(err.message);
          throw new InvalidTokenError(err.message);
        }
        throw err;
      }
    },
  };
}

/**
 * Options for the SDK's `requireBearerAuth`: the verifier, the route's scopes
 * (which the SDK checks, naming them in its challenge) and the metadata URL
 * its challenges name.
 */
export function bearerAuthOptions(
  rs: ResourceServer,
  options?: BearerOptions,
): { verifier: OAuthTokenVerifier; requiredScopes: string[]; resourceMetadataUrl?: string } {
  return {
    verifier: tokenVerifier(rs),
    requiredScopes: options?.scopes ?? [],
    ...(rs.metadataUrl ? { resourceMetadataUrl: rs.metadataUrl } : {}),
  };
}

/** The principal the verifier attached, from a tool handler's `extra.authInfo` (or Express's `req.auth`). */
export function principalOf(info: AuthInfo | undefined): Principal | undefined {
  return info?.extra?.[PRINCIPAL_KEY] as Principal | undefined;
}

/**
 * Holds every tool registered on `server` from now on to the scopes that list
 * it (pontive-spec 44 §12; `rs.authorizeTool`): `registerTool` and `tool`
 * wrap the handler, and so does a later `update({ callback })`, under the
 * tool's current name. A call without a verified principal
 * (`extra.authInfo` from `authInfo`, `requireBearer` or the SDK's
 * `requireBearerAuth`), or whose token holds none of the tool's scopes, never
 * reaches the handler: the SDK answers it as a tool error naming the scopes.
 *
 * A tool error is all a handler can answer, inside a `200`. For the `403`
 * an MCP client steps up from, also refuse the call before the transport with
 * `requireToolScopes(rs)` (Express) or `rs.authorizeToolCalls(principal, body)`;
 * this wrapper is what holds when that is missed. Register tools after
 * wrapping; tools registered before are left as they are.
 *
 * ```ts
 * const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs);
 * server.registerTool("read_file", { description: "Read a file" }, handler); // needs a scope listing read_file
 * ```
 */
export function withToolScopes<S extends McpServer>(server: S, rs: ResourceServer): S {
  type Callback = (...args: unknown[]) => unknown;

  const gate =
    (name: () => string, callback: Callback): Callback =>
    async (...args: unknown[]) => {
      // The handler's last argument is the request's extra, with or without an input schema.
      const extra = args[args.length - 1] as { authInfo?: AuthInfo } | undefined;
      const principal = principalOf(extra?.authInfo);
      if (!principal) throw new Error(`the tool "${name()}" needs a verified Pontive access token`);
      await rs.authorizeTool(principal, name());
      return callback(...args);
    };

  // The tool's current name, which a later update({ name }) changes, so the
  // handler is held to the scopes of the name it is called by.
  type Ref = { name: string };
  const gated = (registered: RegisteredTool, ref: Ref): RegisteredTool => {
    const update = registered.update.bind(registered);
    registered.update = (updates) => {
      if (typeof updates.name === "string") ref.name = updates.name;
      const callback = updates.callback as Callback | undefined;
      update(callback ? { ...updates, callback: gate(() => ref.name, callback) as never } : updates);
    };
    return registered;
  };

  const registerTool = server.registerTool.bind(server) as (name: string, config: unknown, cb: Callback) => RegisteredTool;
  server.registerTool = ((name: string, config: unknown, cb: Callback) => {
    const ref = { name };
    return gated(registerTool(name, config, gate(() => ref.name, cb)), ref);
  }) as never;

  const tool = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const ref = { name };
    const cb = rest.pop() as Callback;
    return gated(tool(name, ...rest, gate(() => ref.name, cb)), ref);
  }) as never;

  return server;
}
