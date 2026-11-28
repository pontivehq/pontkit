import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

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
