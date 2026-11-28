import { decodeJwt } from "jose";

import type { Principal, ResourceServer } from "./resource-server";

/**
 * The MCP TypeScript SDK's `AuthInfo`, structurally, so the adapters that set
 * it (Express's `req.auth`) need not import the SDK.
 */
export interface McpAuthInfo {
  token: string;
  clientId: string;
  scopes: string[];
  /** Seconds since the epoch. */
  expiresAt?: number;
  resource?: URL;
  extra?: Record<string, unknown>;
}

/** Where the principal goes in `AuthInfo.extra`. */
export const PRINCIPAL_KEY = "principal";

export function toMcpAuthInfo(rs: ResourceServer, principal: Principal): McpAuthInfo {
  return {
    token: principal.token,
    clientId: principal.clientId,
    scopes: principal.scopes,
    // The SDK compares this with the clock with no leeway of its own, so the
    // leeway the token was verified with is added to it.
    expiresAt: (decodeJwt(principal.token).exp ?? 0) + rs.leewaySeconds,
    ...(rs.metadataUrl ? { resource: new URL(rs.resource) } : {}),
    extra: { [PRINCIPAL_KEY]: principal },
  };
}
