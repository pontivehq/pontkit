import {
  approvalErrorOf,
  approvalRequestOf,
  approvalWireContext,
  ApprovalRequiredError,
  reasonOf,
  type ApprovalContext,
  type ApprovalRequiredItem,
} from "./approval";
import { managementBase, managementTokenSource, type ManagementCredential } from "./management-credential";
import type { Principal } from "./resource-server";

/**
 * Authorization checks against Pontive for a verified principal (pontive-spec
 * 20 C3, G1, OD-21; agent-identity-implementation-plan §9.5), asked of the
 * authz host in the OpenID AuthZEN Authorization API 1.0's shapes
 * (`POST /access/v1/evaluation`, `/access/v1/evaluations`,
 * `/access/v1/search/resource`; pontive-spec api-route-review D11, D24).
 *
 * Pass the `Principal` the resource server verified, never an id you took
 * from it. For a delegated principal (an agent acting for a user,
 * `principal.isDelegated`) the client sends the raw token, and Pontive
 * derives the user and the agent from it and answers for the intersection of
 * the two. Checking by `principal.sub` would answer for the user alone, wider
 * than the agent may act; this client never does that. A token is sent with
 * the API's identifier it was verified for, `principal.audience`, as
 * `subject.properties.audience`: Pontive refuses a token whose `aud` lacks
 * it, `invalid_token`, so a token minted for another API of the instance is
 * refused too (pontive-spec 58 §12 finding 2).
 *
 * Any other principal is checked by subject, as itself, except in an action
 * check (below), which always sends the token.
 *
 * **Approvals** (pontive-spec 51). For an agent or a third-party client, an
 * action a customer's rule gates answers neither yes nor no: `check` throws an
 * {@link ApprovalRequiredError} with the approval request's id and URL. Pass
 * `options.approval` when you are about to act (an *action check*): only then
 * does Pontive create a request, notify the approvers, and spend an approval
 * once it is granted. A plain check, a batch and a listing never do.
 *
 * **Scopes.** Pontive does not interpret scopes in a check. Pass
 * `options.scopes` and the client applies your API's scope conjunct: the
 * answer is allowed only when the token was granted every one of them. They
 * are tested first, against the verified token's scopes, and a token without
 * them is refused with nothing asked (pontive-spec 56 D7), so an action check
 * never spends an approval on a call the scopes refuse. A check by token is
 * also held to the scopes of the principal Pontive echoes. A listing without
 * them returns no rows and asks nothing.
 *
 * ```ts
 * import { createAuthorizationClient } from "@pontive/server/authorization";
 *
 * const authz = createAuthorizationClient({
 *   managementUrl: "https://api.us.pontive.com",
 *   issuer: "https://acme.auth.us.pontive.app",
 *   credential: { clientId: "sa_…", clientSecret: process.env.PONTIVE_SECRET! },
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

export interface ActionCheckOptions extends CheckOptions {
  /**
   * Makes this an *action check* (pontive-spec 51 §6.3): you are about to act.
   * For a gated caller Pontive then spends an approved request with the same
   * binding, or answers with the pending one, or creates one and notifies its
   * approvers. `{}` will do; a `summary` is what the approver reads, and a
   * `detailsDigest` (`approvalDigest(details)`) ties a one-call approval to
   * this exact call. An action check always sends the token, so a third-party
   * client is told apart from its user.
   */
  approval?: ApprovalContext;
}

/**
 * What a batch or a filter does with an item that needs a person's approval:
 * `"deny"` (the default) answers it like a refusal, failing closed; `"throw"`
 * raises an {@link ApprovalRequiredError} listing every such item, with the
 * binding's request when one exists, after the whole batch is answered.
 */
export type OnApprovalRequired = "throw" | "deny";

export interface BatchCheckOptions extends CheckOptions {
  /** Default `"deny"`. */
  onApprovalRequired?: OnApprovalRequired;
}

export interface ListAccessibleParams {
  /** The resource type key (`org` for organizations). */
  resourceType: string;
  /** Only resources where the principal holds this permission. Required for a delegated principal. */
  permission?: string;
  /** Only resources belonging to this organization. */
  organizationId?: string;
  /** The `nextPageToken` of the page before; none for the first page. */
  pageToken?: string;
  /** The page's size, 1 to 100. */
  limit?: number;
}

/** One resource the principal can reach: a resource search's result, its properties spread. */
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
  /** The searched permission needs a person's approval here for this caller (pontive-spec 51 §7.1). */
  approval_required?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface AccessibleResourcePage {
  data: AccessibleResource[];
  /** The token of the next page, for `pageToken`; none on the last page. */
  nextPageToken?: string;
  /** How many resources the principal reaches in all, when the server says. */
  total?: number;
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
 * An authz host that cannot be reached, or a credential that cannot be
 * exchanged, is `authz_unavailable`. A denied check is not an error: it
 * resolves `false`; an error never allows anything.
 */
export class AuthorizationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AuthorizationError";
  }
}

export interface AuthorizationClientConfig {
  /**
   * The management API's origin in the instance's region, e.g.
   * `https://api.us.pontive.com`: the audience a client-credentials exchange
   * asks a management token for (the origin itself, api-route-review D51), and
   * where the authz host is derived from. A `/v1`, `/mgmt` or `/mgmt/v1`
   * suffix is dropped.
   */
  managementUrl: string;
  /**
   * The authz host, AuthZEN's decision point (`https://authz.us.pontive.com`).
   * Defaults to `managementUrl` with its leading `api.` label replaced by
   * `authz.`, or `managementUrl` itself when it has none (a local
   * management API serves `/access/v1` too).
   */
  authzUrl?: string;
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
  /**
   * Whether the principal holds `permission` on `resource`. Throws an
   * {@link ApprovalRequiredError} when it does but a person must approve the
   * action first; an {@link ApprovalDeniedError} when the approver denied it
   * or the request expired (final: the next action check makes a new
   * request); an `ApprovalError` with code `approval_queue_full` or
   * `approval_rate_limited` when no request could be made.
   */
  check(principal: Principal, permission: string, resource: ResourceRef, options?: ActionCheckOptions): Promise<boolean>;
  /**
   * One answer per item, in order. Sent 100 evaluations per request; each item
   * counts as one check. An item needing approval answers `false`; with
   * `onApprovalRequired: "throw"`, one {@link ApprovalRequiredError} is thrown
   * after every item is answered, its `items` naming each (with the binding's
   * request when one exists) and its `answers` the rest.
   */
  checkBatch(principal: Principal, items: CheckItem[], options?: BatchCheckOptions): Promise<boolean[]>;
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
   *
   * An item whose permission needs a person's approval is left out; with
   * `onApprovalRequired: "throw"` an {@link ApprovalRequiredError} names every
   * such resource instead.
   */
  filterAccessible<T>(
    principal: Principal,
    items: readonly T[],
    idOf: (item: T) => string | null | undefined,
    options: FilterAccessibleOptions,
  ): Promise<T[]>;
}

export interface FilterAccessibleOptions extends CheckOptions {
  /** What to do with an item needing approval: `"deny"` (the default) leaves it out, `"throw"` reports them all. */
  onApprovalRequired?: OnApprovalRequired;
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

/** The most evaluations per AuthZEN evaluations request. */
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
const grantedScopes = (principal: Principal, byToken: boolean, verified: TokenPrincipal | undefined): string[] =>
  byToken && verified ? (verified.scope ?? "").split(" ").filter(Boolean) : principal.scopes;

/**
 * The authz host for a management API origin (api-route-review D11): the
 * management API's base (`managementBase`, so a `/v1`, `/mgmt` or `/mgmt/v1`
 * suffix is dropped) with its leading `api.` label replaced by `authz.`
 * (`https://api.us.pontive.com/v1` → `https://authz.us.pontive.com`), or that
 * base itself when it has none (a local management API serves `/access/v1`
 * too).
 */
export function authzUrlFor(managementUrl: string): string {
  const base = managementBase(managementUrl);
  try {
    const url = new URL(base);
    if (!url.hostname.toLowerCase().startsWith("api.")) return base;
    url.hostname = `authz.${url.hostname.slice("api.".length)}`;
    return trimSlash(`${url.origin}${url.pathname}`);
  } catch {
    return base;
  }
}

// An evaluation's action and resource, AuthZEN's shapes.
const evaluation = (item: CheckItem) => ({
  action: { name: item.permission },
  resource: { type: item.resource.type, id: item.resource.id },
});

// The principal a decision's context echoes for a check by token.
const echoed = (context: unknown): TokenPrincipal | undefined => {
  const principal = context && typeof context === "object" ? (context as { principal?: unknown }).principal : undefined;
  return principal && typeof principal === "object" ? (principal as TokenPrincipal) : undefined;
};

interface Decision {
  decision?: boolean;
  context?: Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

// A refusal's code and message. The authz host answers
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
  const base = `${config.authzUrl ? trimSlash(config.authzUrl) : authzUrlFor(config.managementUrl)}/access/v1`;
  const credentialToken = managementTokenSource({
    credential: config.credential,
    managementUrl: config.managementUrl,
    issuer: config.issuer && trimSlash(config.issuer),
    fetch: fetchImpl,
  });

  // Every AuthZEN call is a POST with a JSON body, so a token never goes in a
  // URL, where proxies and access logs keep it.
  const request = async <T>(url: string, body: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${await credentialToken()}`, accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err) {
      // No answer, or no management token to ask with: never mistaken for a decision.
      const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 503;
      throw new AuthorizationError(status, "authz_unavailable", `the authorization host could not be asked: ${(err as Error).message ?? String(err)}`, {
        cause: err,
      });
    }
    if (!res.ok) {
      const { code, message } = await refusal(res);
      throw new AuthorizationError(res.status, code, message ?? `authorization request failed: ${res.status}`);
    }
    return (await res.json()) as T;
  };

  // The AuthZEN subject: the token for a delegated principal, which Pontive
  // evaluates as the (user, agent) pair (subject type `token`, Pontive's
  // extension), and in an action check, where a bare user subject would hide
  // a third-party client from the approval rules (pontive-spec 51 §5.1); the
  // principal by its kind and id otherwise. A token goes with the API's
  // identifier the resource server verified it for, as
  // subject.properties.audience, so Pontive refuses a token minted for
  // another API too (pontive-spec 58 §12 finding 2).
  const byToken = (principal: Principal, action = false) => principal.isDelegated || action;
  const subject = (principal: Principal, action = false): { type: string; id: string; properties?: { audience: string } } =>
    byToken(principal, action)
      ? { type: "token", id: principal.token, ...(principal.audience ? { properties: { audience: principal.audience } } : {}) }
      : { type: principal.kind, id: principal.sub };

  const check: AuthorizationClient["check"] = async (principal, permission, resource, options) => {
    // The token's scope conjunct first, before anything is asked (pontive-spec 56 D7): without the
    // scopes nothing is allowed, and an action check must not spend an approval on a call it refuses.
    if (!hasScopes(principal.scopes, options?.scopes)) return false;
    const action = options?.approval !== undefined;
    const res = await request<Decision>(`${base}/evaluation`, {
      subject: subject(principal, action),
      ...evaluation({ permission, resource }),
      ...(options?.approval ? { context: approvalWireContext(options.approval) } : {}),
    });
    // And the principal Pontive verified, for a check by token: its scopes, not the ones the handler assumed.
    if (!hasScopes(grantedScopes(principal, byToken(principal, action), echoed(res.context)), options?.scopes)) return false;
    if (res.decision === true) return true;
    const refused = approvalErrorOf(res.context);
    if (refused) throw refused;
    return false;
  };

  const checkBatch: AuthorizationClient["checkBatch"] = async (principal, items, options) => {
    // Scopes first (pontive-spec 56 D7): a token without them is refused every item, and nothing is asked.
    if (!hasScopes(principal.scopes, options?.scopes)) return items.map(() => false);
    const out: boolean[] = [];
    const gated: ApprovalRequiredItem[] = [];
    for (let i = 0; i < items.length; i += MAX_BATCH_ITEMS) {
      const chunk = items.slice(i, i + MAX_BATCH_ITEMS);
      const res = await request<{ evaluations?: Decision[] }>(`${base}/evaluations`, {
        subject: subject(principal),
        evaluations: chunk.map(evaluation),
        options: { evaluations_semantic: "execute_all" },
      });
      const results = res.evaluations ?? [];
      if (results.length !== chunk.length) {
        throw new AuthorizationError(502, undefined, `evaluations answered ${results.length} of ${chunk.length} items`);
      }
      results.forEach((r, j) => {
        const scoped = hasScopes(grantedScopes(principal, byToken(principal), echoed(r.context)), options?.scopes);
        out.push(r.decision === true && scoped);
        if (scoped && r.decision !== true && reasonOf(r.context) === "approval_required") {
          const item = chunk[j]!;
          const request = approvalRequestOf(r.context);
          gated.push({ index: i + j, permission: item.permission, resource: { ...item.resource }, ...(request ? { request } : {}) });
        }
      });
    }
    if (gated.length && options?.onApprovalRequired === "throw") {
      throw new ApprovalRequiredError(gated[0]!.request, {
        items: gated,
        answers: out,
        message: `approval required for ${gated.length} of ${items.length} items`,
      });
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

    const page = {
      ...(params.pageToken ? { token: params.pageToken } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    };
    const res = await request<{
      results?: { type?: string; id?: string; properties?: Record<string, unknown>; approval_required?: unknown }[];
      page?: { next_token?: string; total?: number };
    }>(`${base}/search/resource`, {
      subject: subject(principal),
      ...(params.permission ? { action: { name: params.permission } } : {}),
      resource: { type: params.resourceType },
      ...(params.organizationId ? { context: { organization_id: params.organizationId } } : {}),
      ...(Object.keys(page).length ? { page } : {}),
    });

    const data = (res.results ?? [])
      .filter((r) => typeof r.id === "string" && r.id)
      .map(
        (r) =>
          ({
            roles: [],
            name: "",
            ...r.properties,
            // A gated row says so on the row or in its properties.
            ...(r.approval_required === true ? { approval_required: true } : {}),
            id: r.id!,
            resource_type: r.type ?? params.resourceType,
          }) as AccessibleResource,
      );
    return {
      data,
      ...(res.page?.next_token ? { nextPageToken: res.page.next_token } : {}),
      ...(typeof res.page?.total === "number" ? { total: res.page.total } : {}),
    };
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
    // A retrieval step leaves gated items out unless it asked to hear of them.
    const deny = (options.onApprovalRequired ?? "deny") === "deny";
    if (ids.length <= threshold) {
      const answers = await checkBatch(
        principal,
        ids.map((id) => ({ permission: options.permission, resource: { type: options.resourceType, id } })),
        { ...scoped, onApprovalRequired: deny ? "deny" : "throw" },
      );
      ids.forEach((id, i) => answers[i] && allowed.add(id));
    } else {
      const gated: ApprovalRequiredItem[] = [];
      const position = new Map(ids.map((id, i) => [id, i]));
      const params = { resourceType: options.resourceType, permission: options.permission, limit: LIST_PAGE_SIZE };
      let listed = 0;
      let pageToken: string | undefined;
      do {
        const res = await listAccessible(principal, { ...params, ...(pageToken ? { pageToken } : {}) }, scoped);
        if (res.total !== undefined && res.total > maxListed) throw new ListingTooLargeError(options.resourceType, maxListed);
        listed += res.data.length;
        if (listed > maxListed) throw new ListingTooLargeError(options.resourceType, maxListed);
        for (const r of res.data) {
          // An ancestor listed only because something below it is reachable grants nothing.
          if (r.via_descendant) continue;
          // A row a rule gates is left out or reported; a listing never creates a request.
          if (r.approval_required) {
            const index = position.get(r.id);
            if (index !== undefined) gated.push({ index, permission: options.permission, resource: { type: options.resourceType, id: r.id } });
            continue;
          }
          allowed.add(r.id);
        }
        pageToken = res.data.length ? res.nextPageToken : undefined;
      } while (pageToken);
      // Only the candidates are reported: a gated resource none of the items names is not.
      if (gated.length && !deny) {
        gated.sort((a, b) => a.index - b.index);
        throw new ApprovalRequiredError(undefined, {
          items: gated,
          message: `approval required for ${gated.length} of ${ids.length} ${options.resourceType} resources`,
        });
      }
    }

    return items.filter((item) => {
      const id = idOf(item);
      return typeof id === "string" && allowed.has(id);
    });
  };

  return { check, checkBatch, listAccessible, filterAccessible };
}

export {
  approvalDigest,
  ApprovalDeniedError,
  ApprovalError,
  ApprovalRequiredError,
  ApprovalUnavailableError,
  canonicalJson,
  type ApprovalContext,
  type ApprovalErrorCode,
  type ApprovalRequest,
  type ApprovalRequiredItem,
} from "./approval";
export { managementAudience } from "./management-credential";
export type { ManagementCredential } from "./management-credential";
export type { DelegatedPrincipal, Principal, PrincipalActor, UndelegatedPrincipal } from "./resource-server";
