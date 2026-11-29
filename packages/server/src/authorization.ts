import { managementTokenSource, type ManagementCredential } from "./management-credential";
import type { Principal } from "./resource-server";

/**
 * Authorization checks against Pontive for a verified principal (pontive-spec
 * 20 C3, G1, OD-21; agent-identity-implementation-plan §9.5).
 *
 * Pass the `Principal` the resource server verified, never an id you took
 * from it. For a delegated principal (an agent acting for a user,
 * `principal.isDelegated`) the client sends the raw token, and Pontive
 * derives the user and the agent from it and answers for the intersection of
 * the two. Checking by `principal.sub` would answer for the user alone, wider
 * than the agent may act; this client never does that.
 *
 * Any other principal is checked by subject, as itself.
 *
 * **Scopes.** Pontive does not interpret scopes in a check. Pass
 * `options.scopes` and the client applies your API's scope conjunct: the
 * answer is allowed only when the token was granted every one of them (from
 * the principal Pontive echoes for a check by token, or the verified token's
 * own scopes otherwise). A listing without them returns no rows and asks
 * nothing.
 *
 * ```ts
 * import { createAuthorizationClient } from "@pontive/pontkit-server/authorization";
 *
 * const authz = createAuthorizationClient({
 *   managementUrl: "https://api.us.pontive.com",
 *   issuer: "https://acme.auth.us.pontive.app",
 *   credential: { clientId: "svc_…", clientSecret: process.env.PONTIVE_SECRET! },
 * });
 *
 * if (!(await authz.check(principal, "doc:write", { type: "doc", id: docId }, { scopes: ["docs:write"] }))) {
 *   return new Response("forbidden", { status: 403 });
 * }
 * ```
 */

/** The object a permission is checked on: an organization (`org`), a resource of a custom type, or the root. */
export interface ResourceRef {
  /** The resource type key, e.g. `doc`, or `org` for an organization. */
  type: string;
  /** The organization's or resource's id, or the instance id for the root. */
  id: string;
}

export interface CheckItem {
  permission: string;
  resource: ResourceRef;
}

export interface CheckOptions {
  /** Scopes the token must have been granted as well; the answer is a deny without any of them. */
  scopes?: string[];
}

export interface ListAccessibleParams {
  /** The resource type key (`org` for organizations). */
  resourceType: string;
  /** Only resources where the principal holds this permission. Required for a delegated principal. */
  permission?: string;
  /** Only resources belonging to this organization. */
  organizationId?: string;
  page?: number;
  limit?: number;
}

/** One resource the principal can reach, as the management API lists it. */
export interface AccessibleResource {
  object?: string;
  id: string;
  resource_type: string;
  external_id?: string;
  name: string;
  metadata?: Record<string, string>;
  organization_id?: string;
  parent?: { resource_id: string; resource_type: string };
  slug?: string;
  status?: string;
  /** The role keys held there; for a delegated principal, the keys both the user and the agent hold. */
  roles: string[];
  via_descendant?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  total_pages: number;
}

export interface AccessibleResourcePage {
  data: AccessibleResource[];
  pagination?: Pagination;
}

/** The principal Pontive verified a token as, echoed by a check by token. */
export interface TokenPrincipal {
  sub: string;
  act?: { sub: string; agent_instance?: string };
  aud?: string[];
  scope?: string;
  client_id?: string;
  org_id?: string;
}

/**
 * A refused authorization request. `code` tells "authenticate again"
 * (`invalid_token`: the token expired, is another instance's, or does not
 * verify) from a configuration problem (`403`: the credential lacks
 * `sys:authz:check`) and from a bad request (`delegated_permission_required`).
 * A denied check is not an error: it resolves `false`.
 */
export class AuthorizationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "AuthorizationError";
  }
}

export interface AuthorizationClientConfig {
  /** The management API's origin in the instance's region, e.g. `https://api.us.pontive.com`. */
  managementUrl: string;
  /**
   * A credential holding `sys:authz:check` in the instance: a secret key or
   * management token, a function returning one, or a service account's client
   * credentials (exchanged at `issuer`).
   */
  credential: ManagementCredential;
  /** The instance's issuer; required for client credentials. */
  issuer?: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export interface AuthorizationClient {
  /** Whether the principal holds `permission` on `resource`. */
  check(principal: Principal, permission: string, resource: ResourceRef, options?: CheckOptions): Promise<boolean>;
  /** One answer per item, in order. Sent 100 items per request. */
  checkMany(principal: Principal, items: CheckItem[], options?: CheckOptions): Promise<boolean[]>;
  /**
   * The resources of one type the principal can reach, a page at a time. A
   * delegated principal's listing needs `permission`.
   */
  listAccessible(principal: Principal, params: ListAccessibleParams, options?: CheckOptions): Promise<AccessibleResourcePage>;
}

/** The batch check's most items per request. */
export const MAX_BATCH_ITEMS = 100;

const trimSlash = (value: string) => value.replace(/\/+$/, "");

const hasScopes = (granted: Iterable<string>, required: string[] | undefined): boolean => {
  if (!required?.length) return true;
  const set = new Set(granted);
  return required.every((scope) => set.has(scope));
};

// The scopes a check's answer is held to: for a check by token, those of the
// principal Pontive verified and echoed (the verified token's own when the
// answer echoes none); otherwise the verified token's.
const grantedScopes = (principal: Principal, echoed: TokenPrincipal | undefined): string[] =>
  principal.isDelegated && echoed ? (echoed.scope ?? "").split(" ").filter(Boolean) : principal.scopes;

const wireItem = (item: CheckItem) => ({
  permission: item.permission,
  resource_type: item.resource.type,
  resource_id: item.resource.id,
});

export function createAuthorizationClient(config: AuthorizationClientConfig): AuthorizationClient {
  if (!config.managementUrl) throw new Error("authorization client: managementUrl is required");
  const fetchImpl = config.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const base = `${trimSlash(config.managementUrl)}/mgmt/v1/authz`;
  const credentialToken = managementTokenSource({
    credential: config.credential,
    managementUrl: config.managementUrl,
    issuer: config.issuer && trimSlash(config.issuer),
    fetch: fetchImpl,
  });

  const request = async <T>(url: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = { authorization: `Bearer ${await credentialToken()}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";

    const res = await fetchImpl(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      let code: string | undefined;
      let message = `authorization request failed: ${res.status}`;
      try {
        const err = (await res.json()) as { error?: unknown; code?: unknown; message?: unknown; error_description?: unknown };
        const c = typeof err.code === "string" ? err.code : typeof err.error === "string" ? err.error : undefined;
        code = c;
        const m = typeof err.error_description === "string" ? err.error_description : typeof err.message === "string" ? err.message : undefined;
        if (m) message = m;
      } catch {
        // No JSON body: the status is all there is.
      }
      throw new AuthorizationError(res.status, code, message);
    }
    return (await res.json()) as T;
  };

  // The principal part of a request: the token for a delegated principal,
  // which Pontive evaluates as the (user, agent) pair; the subject otherwise.
  const who = (principal: Principal): { token: string } | { user_id: string } =>
    principal.isDelegated ? { token: principal.token } : { user_id: principal.sub };

  const check: AuthorizationClient["check"] = async (principal, permission, resource, options) => {
    const res = await request<{ allowed?: boolean; principal?: TokenPrincipal }>(`${base}/check`, {
      ...who(principal),
      ...wireItem({ permission, resource }),
    });
    return res.allowed === true && hasScopes(grantedScopes(principal, res.principal), options?.scopes);
  };

  const checkMany: AuthorizationClient["checkMany"] = async (principal, items, options) => {
    const out: boolean[] = [];
    for (let i = 0; i < items.length; i += MAX_BATCH_ITEMS) {
      const chunk = items.slice(i, i + MAX_BATCH_ITEMS);
      const res = await request<{ results?: { allowed?: boolean }[]; principal?: TokenPrincipal }>(`${base}/check/batch`, {
        ...who(principal),
        items: chunk.map(wireItem),
      });
      const results = res.results ?? [];
      if (results.length !== chunk.length) {
        throw new AuthorizationError(502, undefined, `batch check answered ${results.length} of ${chunk.length} items`);
      }
      const scoped = hasScopes(grantedScopes(principal, res.principal), options?.scopes);
      for (const r of results) out.push(scoped && r.allowed === true);
    }
    return out;
  };

  const listAccessible: AuthorizationClient["listAccessible"] = async (principal, params, options) => {
    if (!params.resourceType) throw new Error("listAccessible: resourceType is required");
    if (principal.isDelegated && !params.permission) {
      // A pair holding different roles has no single "reach"; the server
      // refuses it too (400 delegated_permission_required).
      throw new AuthorizationError(400, "delegated_permission_required", "a delegated listing needs a permission");
    }
    // Without the API's scopes the token reaches nothing here: ask nothing.
    if (!hasScopes(principal.scopes, options?.scopes)) return { data: [] };

    const query = new URLSearchParams({ resource_type: params.resourceType });
    if (params.permission) query.set("permission", params.permission);
    if (params.organizationId) query.set("organization_id", params.organizationId);
    if (params.page !== undefined) query.set("page", String(params.page));
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (principal.isDelegated) query.set("token", principal.token);
    else query.set("principal", principal.sub);

    const res = await request<AccessibleResourcePage & { principal?: TokenPrincipal }>(
      `${base}/accessible-resources?${query.toString()}`,
    );
    if (!hasScopes(grantedScopes(principal, res.principal), options?.scopes)) return { data: [] };
    return { data: res.data ?? [], ...(res.pagination ? { pagination: res.pagination } : {}) };
  };

  return { check, checkMany, listAccessible };
}

export type { ManagementCredential } from "./management-credential";
export type { DelegatedPrincipal, Principal, PrincipalActor, UndelegatedPrincipal } from "./resource-server";
