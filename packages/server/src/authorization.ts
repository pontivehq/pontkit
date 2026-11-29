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
  /** One answer per item, in order. Sent 100 items per request; each item counts as one check. */
  checkBatch(principal: Principal, items: CheckItem[], options?: CheckOptions): Promise<boolean[]>;
  /**
   * The resources of one type the principal can reach, a page at a time. A
   * delegated principal's listing needs `permission`.
   */
  listAccessible(principal: Principal, params: ListAccessibleParams, options?: CheckOptions): Promise<AccessibleResourcePage>;
  /**
   * The items the principal may access, in their order: a retrieval set
   * (documents or chunks for a RAG step) filtered to what the principal holds
   * `permission` on. `idOf` names each item's resource id; an item without
   * one is excluded, and items sharing an id (chunks of one document) are
   * checked once and kept or dropped together.
   *
   * Up to `threshold` distinct ids are checked with `checkBatch`; above it,
   * the principal's reach is listed with `listAccessible` and the items
   * filtered locally. A delegated principal is evaluated as the pair, by
   * token, either way.
   */
  filterAccessible<T>(
    principal: Principal,
    items: readonly T[],
    idOf: (item: T) => string | null | undefined,
    options: FilterAccessibleOptions,
  ): Promise<T[]>;
}

export interface FilterAccessibleOptions extends CheckOptions {
  /** The items' resource type key, e.g. `doc`. */
  resourceType: string;
  /** The permission an item needs to be kept, e.g. `doc:read`. */
  permission: string;
  /**
   * The most distinct ids checked by batch; more are filtered by listing.
   * Defaults to {@link DEFAULT_FILTER_THRESHOLD}. `0` always lists;
   * `Infinity` always checks.
   */
  threshold?: number;
  /**
   * The most resources a listing may return before `filterAccessible` gives
   * up with a {@link ListingTooLargeError}. Defaults to
   * {@link DEFAULT_MAX_LISTED}.
   */
  maxListed?: number;
}

/**
 * A listing that reaches more resources than `filterAccessible` will page
 * through. Filter by batch check instead (a lower candidate count, or
 * `threshold: Infinity`).
 */
export class ListingTooLargeError extends Error {
  constructor(
    readonly resourceType: string,
    readonly maxListed: number,
  ) {
    super(
      `filterAccessible: the principal reaches more than ${maxListed} ${resourceType} resources; ` +
        `filter fewer candidates, or pass threshold: Infinity to check them by batch`,
    );
    this.name = "ListingTooLargeError";
  }
}

/** The batch check's most items per request. */
export const MAX_BATCH_ITEMS = 100;

/**
 * `filterAccessible`'s default: up to 100 distinct ids are checked by batch,
 * which is one request, as few as any listing takes, and costs one check per
 * id whatever the principal's reach. Above it a batch takes more requests,
 * while a listing's cost (one check and one request per page of 100) is set by
 * the principal's reach, not the candidate count.
 */
export const DEFAULT_FILTER_THRESHOLD = MAX_BATCH_ITEMS;

/** `filterAccessible`'s default cap on a listing: 100 pages of 100. */
export const DEFAULT_MAX_LISTED = 10_000;

/** The listing's largest page. */
const LIST_PAGE_SIZE = 100;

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

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

// A refusal's code and message. The management API answers
// `{ error: { code, message, … } }`; an OAuth-style `{ error, error_description }`
// and a flat `{ code, message }` are read too.
async function refusal(res: Response): Promise<{ code?: string; message?: string }> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return {}; // No JSON body: the status is all there is.
  }
  if (!body || typeof body !== "object") return {};
  const b = body as Record<string, unknown>;
  if (b.error && typeof b.error === "object") {
    const e = b.error as Record<string, unknown>;
    return { code: str(e.code), message: str(e.message) };
  }
  return { code: str(b.error) ?? str(b.code), message: str(b.error_description) ?? str(b.message) };
}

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
      const { code, message } = await refusal(res);
      throw new AuthorizationError(res.status, code, message ?? `authorization request failed: ${res.status}`);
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

  const checkBatch: AuthorizationClient["checkBatch"] = async (principal, items, options) => {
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

    const filters = {
      resource_type: params.resourceType,
      ...(params.permission ? { permission: params.permission } : {}),
      ...(params.organizationId ? { organization_id: params.organizationId } : {}),
      ...(params.page !== undefined ? { page: params.page } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    };

    // A token never goes in a URL, where proxies and access logs keep it: a
    // delegated listing is a POST with the token in its body. A listing by
    // subject stays a GET.
    let res: AccessibleResourcePage & { principal?: TokenPrincipal };
    if (principal.isDelegated) {
      res = await request(`${base}/accessible-resources`, { token: principal.token, ...filters });
    } else {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) query.set(key, String(value));
      query.set("principal", principal.sub);
      res = await request(`${base}/accessible-resources?${query.toString()}`);
    }
    // A listing echoes no principal; the verified token's own scopes hold it then.
    if (!hasScopes(grantedScopes(principal, res.principal), options?.scopes)) return { data: [] };
    return { data: res.data ?? [], ...(res.pagination ? { pagination: res.pagination } : {}) };
  };

  const filterAccessible: AuthorizationClient["filterAccessible"] = async (principal, items, idOf, options) => {
    if (!options?.resourceType) throw new Error("filterAccessible: resourceType is required");
    if (!options.permission) throw new Error("filterAccessible: permission is required");
    const threshold = options.threshold ?? DEFAULT_FILTER_THRESHOLD;
    const maxListed = options.maxListed ?? DEFAULT_MAX_LISTED;
    const scoped = options.scopes ? { scopes: options.scopes } : undefined;

    // Distinct ids, first-seen order; an item without one is never asked about.
    const ids = [...new Set(items.map(idOf).filter((id): id is string => typeof id === "string" && id !== ""))];
    if (!ids.length) return [];

    const allowed = new Set<string>();
    if (ids.length <= threshold) {
      const answers = await checkBatch(
        principal,
        ids.map((id) => ({ permission: options.permission, resource: { type: options.resourceType, id } })),
        scoped,
      );
      ids.forEach((id, i) => answers[i] && allowed.add(id));
    } else {
      const params = { resourceType: options.resourceType, permission: options.permission, limit: LIST_PAGE_SIZE };
      let listed = 0;
      for (let page = 1; ; page++) {
        const res = await listAccessible(principal, { ...params, page }, scoped);
        if (res.pagination && res.pagination.total > maxListed) throw new ListingTooLargeError(options.resourceType, maxListed);
        listed += res.data.length;
        if (listed > maxListed) throw new ListingTooLargeError(options.resourceType, maxListed);
        // An ancestor listed only because something below it is reachable grants nothing.
        for (const r of res.data) if (!r.via_descendant) allowed.add(r.id);
        const last = res.pagination ? page >= res.pagination.total_pages : res.data.length < LIST_PAGE_SIZE;
        if (last || !res.data.length) break;
      }
    }

    return items.filter((item) => {
      const id = idOf(item);
      return typeof id === "string" && allowed.has(id);
    });
  };

  return { check, checkBatch, listAccessible, filterAccessible };
}

export type { ManagementCredential } from "./management-credential";
export type { DelegatedPrincipal, Principal, PrincipalActor, UndelegatedPrincipal } from "./resource-server";
