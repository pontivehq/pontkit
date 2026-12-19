import { approvalDigest, ApprovalDeniedError, clampSummary } from "./approval";
import { discover, type TokenResponse } from "./oidc";

/**
 * Approval asked for in advance, through CIBA (OpenID Client-Initiated
 * Backchannel Authentication Core 1.0, poll mode; pontive-spec 51 §9).
 *
 * An agent that knows an action needs a person's approval asks before
 * acting: `requestApproval` sends `/oauth2/bc-authorize`, Pontive notifies the
 * approvers, and the agent polls the token endpoint until they decide. Once
 * approved it gets a delegated access token whose `authorization_details`
 * echo the action; the approval is spent at the resource server's check, not
 * by holding the token.
 *
 * ```ts
 * import { requestApproval } from "@pontive/server";
 *
 * const { access_token } = await requestApproval({
 *   issuer: "https://acme.auth.us.pontive.app",
 *   clientId: "agt_…",
 *   clientSecret: process.env.AGENT_SECRET!,
 *   loginHint: "user_…",
 *   action: { type: "permission", resourceType: "invoice", permission: "invoice_pay" },
 *   resource: { type: "invoice", id: "res_inv42" },
 *   summary: "Pay invoice INV-0042, $2,500.00 to Globex",
 *   tokenResource: "https://api.acme.com",
 *   onRequested: ({ expiresIn }) => console.log(`waiting up to ${expiresIn}s for approval`),
 * });
 * ```
 */

/** The action an approval is for (`authorization_details`' `pontive_action`, pontive-spec 51 §9.2). */
export type ApprovalAction =
  | {
      type: "permission";
      /** The resource type key, e.g. `invoice`. */
      resourceType: string;
      /** The permission key, e.g. `invoice_pay`. */
      permission: string;
    }
  | {
      type: "scope";
      /** The scope key, e.g. `files:write`. */
      scope: string;
      /** The registered API's identifier; default the token's (`tokenResource`). */
      api?: string;
      /** The MCP tool, when the scope is asked for one tool. */
      tool?: string;
    }
  | {
      /**
       * The release of a user's provider token on an app's connection
       * (pontive-spec 62 §8.3): approved here, spent by the exchange that
       * releases it (`providerTokens`). No resource and no details.
       */
      type: "connection";
      /** The app, `app_…`. */
      appId: string;
      /** The connection's slug, `google`. */
      connection: string;
    };

export interface RequestApprovalOptions {
  /** The instance's issuer, its auth domain. */
  issuer: string;
  /** The agent's id, `agt_…`. Only agents use CIBA. */
  clientId: string;
  /** The agent's client secret (HTTP Basic). */
  clientSecret?: string;
  /**
   * A client assertion instead of a secret: a `private_key_jwt` or a federated
   * assertion (RFC 7523), or a function returning a fresh one per request.
   */
  clientAssertion?: string | (() => string | Promise<string>);
  /** The user acted for, `user_…`, who has a live delegation to the agent. */
  loginHint?: string;
  /** Or an access token of the user's that token exchange would accept as the subject token. */
  loginHintToken?: string;
  /** The organization the action is in, as for token exchange. */
  organizationId?: string;
  /** Shown to the approver with the summary, at most 64 characters. */
  bindingMessage?: string;
  /** The action. */
  action: ApprovalAction;
  /** The resource, for a permission action; none for a scope or a connection. */
  resource?: { type: string; id: string };
  /** What the approver reads, 1 to 200 characters. */
  summary?: string;
  /** The call's details, digested ({@link approvalDigest}) to bind the approval to this exact call. */
  details?: unknown;
  /** Or the digest itself, `sha256:<hex>`. */
  detailsDigest?: string;
  /** Seconds the request may wait for a decision; capped by the matching rules. Default 600. */
  requestedExpiry?: number;
  /** The API the token is for (RFC 8707 `resource`). */
  tokenResource?: string;
  /** The token's scopes. */
  scope?: string | string[];
  /** Called once the request is made, with its id, before polling starts. */
  onRequested?: (request: { id: string; expiresIn: number; interval: number }) => void | Promise<void>;
  /** Stops waiting; the pending request is canceled, best effort. */
  signal?: AbortSignal;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** The token an approved CIBA request issues. */
export interface ApprovedToken extends TokenResponse {
  /** The approval request's id, `apr_…` (the `auth_req_id`). */
  approvalRequestId: string;
  /** The action, echoed with its `approval_request_id`. */
  authorization_details?: unknown[];
}

/** A refusal from the backchannel or token endpoint that is not a decision: a bad request, no delegation, an action the pair could not do. */
export class CibaError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    description: string,
  ) {
    super(`ciba ${status} ${code}${description ? `: ${description}` : ""}`);
    this.name = "CibaError";
  }
}

const CIBA_GRANT = "urn:openid:params:grant-type:ciba";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const DEFAULT_INTERVAL = 5;

const trimSlash = (value: string) => value.replace(/\/+$/, "");

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("the approval wait was aborted", "AbortError");
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function oauthError(res: Response): Promise<{ code: string; description: string }> {
  try {
    const body = (await res.json()) as { error?: unknown; error_description?: unknown };
    return {
      code: typeof body.error === "string" ? body.error : "unknown_error",
      description: typeof body.error_description === "string" ? body.error_description : "",
    };
  } catch {
    return { code: "unknown_error", description: "" };
  }
}

/**
 * Asks for a person's approval before acting, and waits for it (pontive-spec
 * 51 §9): `/oauth2/bc-authorize` with the action, then the token endpoint
 * polled with the CIBA grant, `authorization_pending` waited out and
 * `slow_down` widening the interval by 5 seconds.
 *
 * Resolves with the token once approved. Throws an `ApprovalDeniedError`
 * (`approval_denied`: denied or canceled; `approval_expired`: not decided in
 * time), a {@link CibaError} for any other refusal, or the signal's reason
 * when aborted.
 */
export async function requestApproval(options: RequestApprovalOptions): Promise<ApprovedToken> {
  const issuer = trimSlash(options.issuer);
  if (!issuer) throw new Error("requestApproval: issuer is required");
  if (!options.clientId) throw new Error("requestApproval: clientId is required");
  if (!options.loginHint && !options.loginHintToken) {
    throw new Error("requestApproval: loginHint (user_…) or loginHintToken names the user acted for");
  }
  const { action } = options;
  if (action.type === "connection") {
    if (!action.appId || !action.connection) throw new TypeError("requestApproval: a connection action names its appId and connection");
    if (options.resource || options.details !== undefined || options.detailsDigest) {
      throw new TypeError("requestApproval: a connection action takes no resource, details or detailsDigest");
    }
  }
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const disc = (await discover(issuer, fetchImpl)) as Awaited<ReturnType<typeof discover>> & {
    backchannel_authentication_endpoint?: string;
  };
  const backchannel = disc.backchannel_authentication_endpoint ?? `${issuer}/oauth2/bc-authorize`;

  // Client authentication, as at the token endpoint: HTTP Basic with a
  // secret, or a client assertion in the form; client_id always.
  const post = async (url: string, params: Record<string, string>, signal = options.signal): Promise<Response> => {
    const body = new URLSearchParams(params);
    body.set("client_id", options.clientId);
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (options.clientSecret) {
      headers.authorization = `Basic ${btoa(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`)}`;
    } else if (options.clientAssertion) {
      const assertion = typeof options.clientAssertion === "function" ? await options.clientAssertion() : options.clientAssertion;
      body.set("client_assertion_type", ASSERTION_TYPE);
      body.set("client_assertion", assertion);
    }
    return fetchImpl(url, { method: "POST", headers, body, ...(signal ? { signal } : {}) });
  };

  const summary = clampSummary(options.summary);
  const digest = options.detailsDigest ?? (options.details !== undefined ? await approvalDigest(options.details) : undefined);
  const detail = {
    type: "pontive_action",
    action:
      action.type === "permission"
        ? { type: "permission", resource_type: action.resourceType, permission: action.permission }
        : action.type === "connection"
          ? { type: "connection", app_id: action.appId, connection: action.connection }
          : { type: "scope", scope: action.scope, ...(action.api ? { api: action.api } : {}), ...(action.tool ? { tool: action.tool } : {}) },
    ...(options.resource ? { resource: { type: options.resource.type, id: options.resource.id } } : {}),
    ...(summary ? { summary } : {}),
    ...(digest ? { details_digest: digest } : {}),
  };
  const scope = Array.isArray(options.scope) ? options.scope.join(" ") : options.scope;

  const started = await post(backchannel, {
    ...(options.loginHint ? { login_hint: options.loginHint } : {}),
    ...(options.loginHintToken ? { login_hint_token: options.loginHintToken } : {}),
    ...(options.organizationId ? { organization_id: options.organizationId } : {}),
    ...(options.bindingMessage ? { binding_message: options.bindingMessage } : {}),
    authorization_details: JSON.stringify([detail]),
    ...(options.requestedExpiry !== undefined ? { requested_expiry: String(options.requestedExpiry) } : {}),
    ...(options.tokenResource ? { resource: options.tokenResource } : {}),
    ...(scope ? { scope } : {}),
  });
  if (!started.ok) {
    const { code, description } = await oauthError(started);
    throw new CibaError(started.status, code, description);
  }
  const answer = (await started.json()) as { auth_req_id?: unknown; expires_in?: unknown; interval?: unknown };
  if (typeof answer.auth_req_id !== "string" || !answer.auth_req_id) {
    throw new CibaError(started.status, "invalid_response", "bc-authorize answered no auth_req_id");
  }
  const id = answer.auth_req_id;
  const expiresIn = typeof answer.expires_in === "number" ? answer.expires_in : 600;
  let interval = typeof answer.interval === "number" && answer.interval >= 0 ? answer.interval : DEFAULT_INTERVAL;
  await options.onRequested?.({ id, expiresIn, interval });

  const request = { id, status: "pending" };
  try {
    for (;;) {
      await sleep(interval * 1000, options.signal);
      const res = await post(disc.token_endpoint, { grant_type: CIBA_GRANT, auth_req_id: id });
      if (res.ok) return { ...((await res.json()) as TokenResponse & { authorization_details?: unknown[] }), approvalRequestId: id };

      const { code, description } = await oauthError(res);
      switch (code) {
        case "authorization_pending":
          continue;
        case "slow_down":
          interval += 5;
          continue;
        case "access_denied":
          throw new ApprovalDeniedError("approval_denied", { ...request, status: "denied" }, description || undefined);
        case "expired_token":
          throw new ApprovalDeniedError("approval_expired", { ...request, status: "expired" }, description || undefined);
        default:
          throw new CibaError(res.status, code, description);
      }
    }
  } catch (err) {
    // Given up on: cancel the pending request so its approvers are not asked for nothing (§9.4).
    // The cancel call authenticates as the others do, without the aborted signal.
    if (options.signal?.aborted) await post(`${trimSlash(backchannel)}/cancel`, { auth_req_id: id }, undefined).catch(() => undefined);
    throw err;
  }
}
