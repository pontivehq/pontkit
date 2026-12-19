import { decodeJwt } from "jose";

import { ApprovalDeniedError, ApprovalError, type ApprovalToolResult } from "./approval";
import { discover } from "./oidc";

/**
 * A user's provider token, released to an agent or an API's backend
 * (pontive-spec 62, agents using connected accounts).
 *
 * The user connected their Google (or Slack, or any provider's) account to
 * the customer's app. An agent acting for that user, or a registered API's
 * backend acting for the user whose token it received, asks the instance's
 * token endpoint for the user's provider token by token exchange (RFC 8693).
 * The client's credential decides the path: an agent (`agt_…`) proves a live
 * delegation with its own delegated token, the user's token or the grant's
 * `dlg_` id; an API's backend service account (`sa_…`) sends the user's
 * token its API received.
 *
 * ```ts
 * import { InteractionRequiredError, providerTokens } from "@pontive/server";
 *
 * const tokens = providerTokens({
 *   issuer: "https://acme.auth.us.pontive.app",
 *   clientId: "agt_…",
 *   clientSecret: process.env.AGENT_SECRET!,
 * });
 *
 * try {
 *   const google = await tokens.get({
 *     subjectToken: delegatedToken, // or delegationId: "dlg_…"
 *     appId: "app_…",
 *     connection: "google",
 *     scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
 *     purpose: "Read Ann's calendar to prepare tomorrow's meeting",
 *   });
 *   await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList", {
 *     headers: { authorization: `Bearer ${google.accessToken}` },
 *   });
 * } catch (err) {
 *   // The user must connect, reconnect, grant a scope, or a person must
 *   // approve: send them to err.interactionUri, then call get again.
 *   if (err instanceof InteractionRequiredError) console.log(err.reason, err.interactionUri);
 *   else throw err;
 * }
 * ```
 *
 * A release is kept in memory, per client, until 60 seconds before the token
 * expires and at most 5 minutes, so a revoked delegation or a disconnect is
 * seen within that (62 §12.2, §13). Each release is an audit entry and a
 * quarter of an M2M token, so repeated calls inside that bound make one.
 * No token is ever logged, and no error carries one.
 */

/** The `requested_token_type` that asks for a provider token, and the answer's `issued_token_type`. */
export const PROVIDER_ACCESS_TOKEN_TYPE = "urn:pontive:params:oauth:token-type:provider-access-token";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const DELEGATION_GRANT_TYPE = "urn:pontive:params:oauth:token-type:delegation-grant";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** How long a release is kept at most, and how long before its expiry it is dropped. */
const MAX_KEEP_MS = 5 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;
/** The most releases one client keeps; the expired go first, then the oldest. */
const MAX_ENTRIES = 1000;

export interface ProviderTokensOptions {
  /** The instance's issuer, its auth domain. */
  issuer: string;
  /** The agent's id (`agt_…`), or the API backend's service account (`sa_…`). */
  clientId: string;
  /** The client's secret, sent with HTTP Basic. */
  clientSecret?: string;
  /**
   * A client assertion instead of a secret: a `private_key_jwt` or a federated
   * assertion (RFC 7523), or a function returning a fresh one per request.
   */
  clientAssertion?: string | (() => string | Promise<string>);
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export interface ProviderTokenRequest {
  /**
   * The proof of the user: on an agent, its own delegated token, the user's
   * access token or (`delegationId`) the grant; on an API's backend, the
   * user's access token its API received.
   */
  subjectToken?: string;
  /** An agent's delegation grant, `dlg_…`, instead of a token. */
  delegationId?: string;
  /** The app the user connected the account to, `app_…`. */
  appId: string;
  /** The app's connection, by its slug: `google`. */
  connection: string;
  /** The provider scopes this call needs; each must be allowed and granted. None: no minimum. */
  scopes?: string[];
  /** Why this release, 1 to 200 characters: recorded, and an approver's summary when a rule gates it. */
  purpose?: string;
  /** Which run of the agent asks, as at every agent grant. Agents only. */
  agentInstance?: string;
  /** Stops waiting for the answer. */
  signal?: AbortSignal;
}

/** A released provider token. */
export interface ProviderToken {
  /** The user's access token at the provider: send it to the provider's API, never to a log. */
  accessToken: string;
  /** When it expires, in milliseconds since the epoch; absent for a token the provider gave no expiry. */
  expiresAt?: number;
  /** The scopes the token carries, which may be more than this caller was allowed (62 D4). */
  scopes: string[];
  /** The connected account, `cac_…`. */
  connectedAccountId: string;
}

export interface ProviderTokens {
  /**
   * The user's provider token for `appId`'s `connection`: kept from an
   * earlier release when one is current, else asked for. Throws an
   * {@link InteractionRequiredError} when the user must act first, an
   * `ApprovalDeniedError` when a person denied the release or the approval
   * expired, an `ApprovalError` when no approval could be asked for now, and
   * a {@link ProviderTokenError} for any other refusal.
   */
  get(request: ProviderTokenRequest): Promise<ProviderToken>;
}

/** Why the user must act (62 §7.1); a reason added later passes through as it is. */
export type InteractionReason =
  | "account_not_connected"
  | "reconnect_required"
  | "insufficient_granted_scopes"
  | "approval_required"
  | (string & {});

const CONNECT_REASONS: Record<string, { first: (connection: string, missing: string[]) => string; verb: string; asks: string }> = {
  account_not_connected: {
    first: (c) => `The user has not connected their ${c} account.`,
    verb: "connect it",
    asks: "This call needs your %s account. Open the page to connect it.",
  },
  reconnect_required: {
    first: (c) => `The user's ${c} account must be connected again.`,
    verb: "reconnect it",
    asks: "This call needs your %s account connected again. Open the page to reconnect it.",
  },
  insufficient_granted_scopes: {
    first: (c, missing) => `The user has not granted every ${c} scope this call needs${missing.length ? ` (${missing.join(", ")})` : ""}.`,
    verb: "grant them",
    asks: "This call needs more access to your %s account. Open the page to grant it.",
  },
};

const connectReason = (reason: string) => (Object.hasOwn(CONNECT_REASONS, reason) ? CONNECT_REASONS[reason] : undefined);

/**
 * The user must act before the token is released (62 §7.1): connect the
 * account (`account_not_connected`), connect it again (`reconnect_required`),
 * grant scopes the call needs (`insufficient_granted_scopes`, with
 * `missingScopes`), or wait for a person's approval (`approval_required`,
 * with `approvalRequestId`). Send the user to `interactionUri` and call
 * `get` again; the retry needs nothing from this error. Without a link no
 * connect could serve: the user signs in to the app with the provider.
 */
export class InteractionRequiredError extends Error {
  /** Why the user must act. */
  readonly reason: InteractionReason;
  /** Where to send them: the hosted `/connect` page, or `/approve` for an approval. */
  readonly interactionUri: string | undefined;
  /** For `insufficient_granted_scopes`: the scopes the call named that the account lacks. */
  readonly missingScopes: string[];
  /** For `approval_required`: the approval request, `apr_…`. */
  readonly approvalRequestId: string | undefined;
  /** The app and the connection the release was for. */
  readonly appId: string;
  readonly connection: string;
  /** The token endpoint's status. */
  readonly status: number;

  constructor(fields: {
    reason: InteractionReason;
    interactionUri?: string;
    missingScopes?: string[];
    approvalRequestId?: string;
    appId: string;
    connection: string;
    status?: number;
  }) {
    super(`the user must act before their ${fields.connection} token is released: ${fields.reason}`);
    this.name = "InteractionRequiredError";
    this.reason = fields.reason;
    this.interactionUri = fields.interactionUri;
    this.missingScopes = fields.missingScopes ?? [];
    this.approvalRequestId = fields.approvalRequestId;
    this.appId = fields.appId;
    this.connection = fields.connection;
    this.status = fields.status ?? 400;
  }

  /** What an MCP tool error says for it: the link and what to do, never the token endpoint's own words. */
  toolErrorText(): string {
    const c = this.connection;
    const uri = this.interactionUri;
    const connect = connectReason(this.reason);
    if (connect) {
      const first = connect.first(c, this.missingScopes);
      return uri
        ? `${first} Ask them to open ${uri} to ${connect.verb}, then call the tool again.`
        : `${first} Ask them to sign in to the app with ${c}, then call the tool again.`;
    }
    if (this.reason === "approval_required") {
      const first = `Releasing the user's ${c} token needs a person's approval.`;
      return uri ? `${first} Open ${uri} to review it, then call the tool again.` : `${first} Call the tool again once it is approved.`;
    }
    const first = `The user must act before this call can use their ${c} account (${this.reason}).`;
    return uri ? `${first} Ask them to open ${uri}, then call the tool again.` : `${first} Call the tool again once they have.`;
  }

  /** The message of the URL-mode elicitation an MCP server sends with `interactionUri`. */
  elicitationMessage(): string {
    const c = this.connection;
    const connect = connectReason(this.reason);
    if (connect) return connect.asks.replace("%s", c);
    if (this.reason === "approval_required") return `This call needs a person's approval before your ${c} account is used. Open the page to review it.`;
    return `This call needs you to act before it can use your ${c} account. Open the page to continue.`;
  }
}

/**
 * A refusal from the token endpoint that the user cannot fix by acting:
 * `invalid_grant` (no live delegation), `unauthorized_client` (no ceiling on
 * the connection, or agent delegation off), `invalid_scope`,
 * `invalid_request`, `invalid_client`, `temporarily_unavailable` (the
 * provider could not refresh the token; retry later) and the like.
 */
export class ProviderTokenError extends Error {
  constructor(
    /** The token endpoint's HTTP status. */
    readonly status: number,
    /** The OAuth error code; `unknown_error` for an answer that is not one, `invalid_response` for a release with no token. */
    readonly code: string,
    /** The token endpoint's `error_description`, for logs. */
    readonly description: string,
  ) {
    super(`provider token ${status} ${code}${description ? `: ${description}` : ""}`);
    this.name = "ProviderTokenError";
  }
}

/**
 * The MCP tool error an {@link InteractionRequiredError} is answered with:
 * text naming the link and what the user does there, for the model to show
 * its user. `withToolScopes` answers with it when it cannot elicit the link.
 */
export function interactionToolError(err: InteractionRequiredError): ApprovalToolResult {
  return { content: [{ type: "text", text: err.toolErrorText() }], isError: true };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The subject's user and organization, read from its claims for the cache key alone; never verified, never trusted. */
function subjectKey(request: ProviderTokenRequest): string | undefined {
  if (request.delegationId) return JSON.stringify(["dlg", request.delegationId]);
  if (!request.subjectToken) return undefined;
  try {
    const { sub, org_id: org } = decodeJwt(request.subjectToken);
    if (typeof sub !== "string" || !sub) return undefined;
    return JSON.stringify(["sub", sub, typeof org === "string" ? org : ""]);
  } catch {
    return undefined;
  }
}

function cacheKey(request: ProviderTokenRequest): string | undefined {
  const subject = subjectKey(request);
  if (!subject) return undefined;
  const scopes = [...new Set(request.scopes ?? [])].sort();
  return JSON.stringify([subject, request.appId, request.connection, scopes]);
}

/** The refusal an error body stands for. */
function refusal(status: number, body: unknown, request: ProviderTokenRequest): Error {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const code = str(b.error) ?? "unknown_error";
  const description = typeof b.error_description === "string" ? b.error_description : "";
  const approvalRequestId = str(b.approval_request_id);
  if (code === "interaction_required") {
    const missing = Array.isArray(b.missing_scopes) ? b.missing_scopes.filter((s): s is string => typeof s === "string") : [];
    return new InteractionRequiredError({
      reason: str(b.interaction_reason) ?? "interaction_required",
      ...(str(b.interaction_uri) ? { interactionUri: str(b.interaction_uri) } : {}),
      missingScopes: missing,
      ...(approvalRequestId ? { approvalRequestId } : {}),
      appId: request.appId,
      connection: request.connection,
      status,
    });
  }
  const approvalReason = str(b.approval_reason);
  if (code === "access_denied" && approvalReason) {
    const approvalRequest = (s: string) => (approvalRequestId ? { id: approvalRequestId, status: s } : undefined);
    if (approvalReason === "approval_denied") return new ApprovalDeniedError("approval_denied", approvalRequest("denied"));
    if (approvalReason === "approval_expired") return new ApprovalDeniedError("approval_expired", approvalRequest("expired"));
    return new ApprovalError(approvalReason, approvalRequest("pending"), `no approval request could be made: ${approvalReason}`);
  }
  return new ProviderTokenError(status, code, description);
}

/** `promise`, or the signal's reason once it aborts first. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const reason = () => signal.reason ?? new DOMException("the provider token wait was aborted", "AbortError");
  if (signal.aborted) return Promise.reject(reason());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** A caller's own copy of a kept release, so no caller changes another's. */
const copy = (token: ProviderToken): ProviderToken => ({ ...token, scopes: [...token.scopes] });

/** The scopes a token carries, from the answer's `scope`. */
const splitScopes = (scope: unknown): string[] => (typeof scope === "string" ? scope.split(" ").filter(Boolean) : []);

/**
 * A provider-token client for one agent or one API backend (pontive-spec 62
 * §13): `get` exchanges a proof of the user for their provider token, kept
 * in memory per client as the module's comment says.
 */
export function providerTokens(options: ProviderTokensOptions): ProviderTokens {
  const issuer = options.issuer?.replace(/\/+$/, "");
  if (!issuer) throw new TypeError("providerTokens: issuer is required");
  if (!options.clientId) throw new TypeError("providerTokens: clientId is required");
  if (!options.clientSecret === !options.clientAssertion) {
    throw new TypeError("providerTokens: set one of clientSecret and clientAssertion");
  }
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  const kept = new Map<string, { token: ProviderToken; until: number }>();
  const inFlight = new Map<string, Promise<ProviderToken>>();

  const keep = (key: string, token: ProviderToken, now: number) => {
    const until = Math.min(now + MAX_KEEP_MS, token.expiresAt !== undefined ? token.expiresAt - EXPIRY_MARGIN_MS : Infinity);
    if (now >= until) return;
    kept.delete(key);
    if (kept.size >= MAX_ENTRIES) {
      for (const [k, v] of kept) if (now >= v.until) kept.delete(k);
      // Still full: the oldest go first, a Map keeping its insertion order.
      for (const k of kept.keys()) {
        if (kept.size < MAX_ENTRIES) break;
        kept.delete(k);
      }
    }
    kept.set(key, { token, until });
  };

  const exchange = async (request: ProviderTokenRequest, signal: AbortSignal | undefined): Promise<ProviderToken> => {
    const disc = await discover(issuer, fetchImpl);
    const body = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: options.clientId,
      subject_token: (request.subjectToken ?? request.delegationId)!,
      subject_token_type: request.subjectToken ? ACCESS_TOKEN_TYPE : DELEGATION_GRANT_TYPE,
      requested_token_type: PROVIDER_ACCESS_TOKEN_TYPE,
      app_id: request.appId,
      connection: request.connection,
    });
    if (request.scopes?.length) body.set("scope", request.scopes.join(" "));
    if (request.purpose !== undefined) body.set("purpose", request.purpose);
    if (request.agentInstance !== undefined) body.set("agent_instance", request.agentInstance);
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (options.clientSecret) {
      headers.authorization = `Basic ${btoa(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`)}`;
    } else {
      const assertion = typeof options.clientAssertion === "function" ? await options.clientAssertion() : options.clientAssertion!;
      body.set("client_assertion_type", ASSERTION_TYPE);
      body.set("client_assertion", assertion);
    }

    const res = await fetchImpl(disc.token_endpoint, {
      method: "POST",
      headers,
      body,
      ...(signal ? { signal } : {}),
    });
    let answer: unknown;
    try {
      answer = await res.json();
    } catch {
      answer = undefined;
    }
    if (!res.ok) throw refusal(res.status, answer, request);
    const a = answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
    const accessToken = str(a.access_token);
    if (!accessToken) throw new ProviderTokenError(res.status, "invalid_response", "the token endpoint answered no access_token");
    const expiresIn = typeof a.expires_in === "number" && Number.isFinite(a.expires_in) ? a.expires_in : undefined;
    return {
      accessToken,
      ...(expiresIn !== undefined ? { expiresAt: Date.now() + expiresIn * 1000 } : {}),
      scopes: splitScopes(a.scope),
      connectedAccountId: str(a.connected_account_id) ?? "",
    };
  };

  return {
    async get(request: ProviderTokenRequest): Promise<ProviderToken> {
      if (!request?.appId) throw new TypeError("providerTokens.get: appId is required");
      if (!request.connection) throw new TypeError("providerTokens.get: connection is required");
      if (!request.subjectToken === !request.delegationId) {
        throw new TypeError("providerTokens.get: name the user by one of subjectToken and delegationId");
      }
      const key = cacheKey(request);
      if (key === undefined) return exchange(request, request.signal);

      const hit = kept.get(key);
      if (hit && Date.now() < hit.until) return copy(hit.token);
      if (hit) kept.delete(key);

      // One request per key at a time, shared by every caller; each caller's
      // own signal stops its own wait, never the others'.
      let pending = inFlight.get(key);
      if (!pending) {
        pending = exchange(request, undefined)
          .then((token) => {
            keep(key, token, Date.now());
            return token;
          })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      const mine = pending.then(copy);
      return request.signal ? abortable(mine, request.signal) : mine;
    },
  };
}
