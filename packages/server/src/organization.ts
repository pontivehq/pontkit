import { decodeJwt } from "jose";

/**
 * The organization a session acts in, as its access token states it. Roles
 * and permissions are the user's effective ones there, which the auth server
 * resolves afresh on every refresh.
 */
export interface Organization {
  id: string;
  /**
   * Every role the user effectively holds there. There is no single "role":
   * a member can hold several and roles have no precedence, so check for the
   * one you need.
   */
  roles: string[];
  permissions: string[];
}

/** The route, under `basePath`, that moves a session to another organization. */
export const SWITCH_ORGANIZATION_ROUTE = "switch-organization";

/**
 * Why a switch did not happen, on the return path as `organization_error`:
 * `not_a_member` when the user cannot act in that organization.
 */
export const ORGANIZATION_ERROR_PARAM = "organization_error";

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** The organization in a set of access-token claims, or null for none. */
export function organizationFromClaims(claims: Record<string, unknown>): Organization | null {
  const id = claims.org_id;
  if (typeof id !== "string" || id === "") return null;

  return {
    id,
    roles: strings(claims.roles),
    permissions: strings(claims.permissions),
  };
}

/**
 * The organization an access token acts in. The token is read, not verified:
 * this is only ever called on a token that was verified, or that came straight
 * from the token endpoint over TLS.
 */
export function organizationFromToken(accessToken: string): Organization | null {
  try {
    return organizationFromClaims(decodeJwt(accessToken));
  } catch {
    return null;
  }
}

/**
 * The path a browser is sent to, on this app, to switch organization and
 * then land on `returnTo`. Link to it, or redirect to it from a server action.
 */
export function switchOrganizationPath(basePath: string, organizationId: string, returnTo = "/"): string {
  const params = new URLSearchParams({ organization_id: organizationId, returnTo });

  return `${basePath}/${SWITCH_ORGANIZATION_ROUTE}?${params.toString()}`;
}
