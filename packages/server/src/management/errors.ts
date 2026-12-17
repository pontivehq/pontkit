import type { OrganizationAgentFilter } from "./generated/types";

/** One per-field finding of a refusal. */
export interface ErrorDetail {
  field?: string;
  code?: string;
  message?: string;
  path?: string;
  [key: string]: unknown;
}

/**
 * A refusal from the management API: a non-2xx answer, with the API's error
 * envelope. Each status has its own subclass (`NotFoundError`,
 * `RateLimitError`, …); read `code` for the precise reason.
 *
 * ```ts
 * try {
 *   await pontive.organizations.createMember(org, { user_id });
 * } catch (err) {
 *   if (err instanceof PontiveAPIError && err.code === "seat_limit_reached") { … }
 *   else throw err;
 * }
 * ```
 */
export class PontiveAPIError extends Error {
  /** The HTTP status. */
  readonly status: number;
  /** The category: validation_error, authentication_error, authorization_error, not_found, conflict_error, rate_limit_error or internal_error. */
  readonly type?: string;
  /** The machine-readable reason, such as `permission_denied` or `seat_limit_reached`. */
  readonly code?: string;
  /** The request parameter the error is about, when there is one. */
  readonly param?: string;
  /** Documentation about the error, when there is some. */
  readonly docUrl?: string;
  /** Per-field findings, on a refusal that has them. */
  readonly details: ErrorDetail[];
  /** The `X-Request-ID` the API answered with; quote it to support. */
  readonly requestId?: string;
  /** The response's headers. */
  readonly headers: Headers;
  /** The response body as it came (parsed JSON, or text). */
  readonly body: unknown;

  constructor(status: number, headers: Headers, body: unknown) {
    const env = (body as { error?: Record<string, unknown> } | undefined)?.error ?? {};
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const code = str(env.code);
    const requestId = headers.get("x-request-id") ?? undefined;
    const message = str(env.message) ?? `HTTP ${status}`;
    super(`pontive: ${status}${code ? ` ${code}` : ""}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
    this.name = new.target.name;
    this.status = status;
    this.type = str(env.type);
    this.code = code;
    this.param = str(env.param);
    this.docUrl = str(env.doc_url);
    this.details = Array.isArray(env.details) ? (env.details as ErrorDetail[]) : [];
    this.requestId = requestId;
    this.headers = headers;
    this.body = body;
  }

  /**
   * The error for a status: a code's own subclass when the code came with the
   * status it is documented at, else the status's subclass where it has one.
   */
  static from(status: number, headers: Headers, body: unknown): PontiveAPIError {
    const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
    const byCode = typeof code === "string" ? CODE.get(code) : undefined;
    const Kind =
      (byCode?.status === status ? byCode.kind : undefined) ??
      STATUS[status] ??
      (status >= 500 ? InternalServerError : PontiveAPIError);
    return new Kind(status, headers, body);
  }
}

/** 400 */
export class BadRequestError extends PontiveAPIError {}
/** 401: the credential is missing, wrong, expired or for another API. */
export class AuthenticationError extends PontiveAPIError {}
/** 403: the credential may not do this. */
export class PermissionDeniedError extends PontiveAPIError {}
/** 404 */
export class NotFoundError extends PontiveAPIError {}
/** 409 */
export class ConflictError extends PontiveAPIError {}
/**
 * 409 `preview_stale`: a project's upgrade to b2b was sent with a token that is missing, expired
 * or not the current preview's, or whose figures no longer hold. Call
 * `platform.projects.previewUpgrade` again, show its figures, and upgrade with its token.
 */
export class PreviewStaleError extends ConflictError {}
/**
 * 409 `organization_limit_exceeded`: an instance of the project holds more organizations than the
 * workspace's plan allows, which refuses its upgrade to b2b. Change the plan first.
 */
export class OrganizationLimitExceededError extends ConflictError {}
/** 409 `tenancy_mode_b2b`: the project is already b2b. A project is upgraded once, and never back. */
export class TenancyModeB2BError extends ConflictError {}
/** 412: an `If-Match` that no longer matches. */
export class PreconditionFailedError extends PontiveAPIError {}
/** 422: the request is understood but invalid; `details` says where. */
export class UnprocessableEntityError extends PontiveAPIError {}
/** 429: retried automatically first; this is what is left after the retries. */
export class RateLimitError extends PontiveAPIError {
  /**
   * The seconds the API asked to wait before trying again, from its
   * `Retry-After` header (an HTTP date counted from now); unset when it named
   * none.
   */
  readonly retryAfter?: number;

  constructor(status: number, headers: Headers, body: unknown) {
    super(status, headers, body);
    const seconds = retryAfterSeconds(headers);
    if (seconds !== undefined) this.retryAfter = seconds;
  }
}
/** 5xx */
export class InternalServerError extends PontiveAPIError {}

// --- actor limits (pontive-spec 39, Error Handling) ------------------------------------------------

/**
 * 409 `actor_limit_conflict`: the Customer already has an actor limit in this
 * source for the same target, `counts` and measure. Change that one instead.
 */
export class ActorLimitConflictError extends ConflictError {}
/**
 * 409 `actor_limit_quota_reached`: the limit would pass a cap: the Customer's
 * 100 in its source, the instance's `limits.actor_limits`, a package's 20 or
 * billing settings' 20 defaults.
 */
export class ActorLimitQuotaReachedError extends ConflictError {}
/**
 * 409 `actor_limit_from_plan`: an update or delete through
 * `billing.actorLimits` of a `plan` limit, a default included. A plan limit
 * changes by a contract edit (`set_actor_limit`, `unset_actor_limit`) or in
 * billing settings' `default_actor_limits`.
 */
export class ActorLimitFromPlanError extends ConflictError {}
/**
 * 403 `actor_limit_not_allowed`: an end customer set a customer-layer limit
 * while the package's `self_service.actor_limits` is off. A delete is still
 * allowed, and the limits already set stay in force.
 */
export class ActorLimitNotAllowedError extends PermissionDeniedError {}
/**
 * 403 `actor_limit_not_editable`: an end customer changed a `plan` or
 * `manual` limit, or the client updated a `customer` one. Only the source
 * that set a limit changes it.
 */
export class ActorLimitNotEditableError extends PermissionDeniedError {}
/**
 * 422 `actor_limit_target_invalid`: a target the limit's source does not take:
 * a named one in a package or a default; in the customer layer one that is not
 * the Customer's own member, agent or service account, a named `secret_key` or
 * `external` one, or `each` with `service_account`; or `counts` on a target
 * that is not a person. `param` and `details` name the field.
 */
export class ActorLimitTargetInvalidError extends UnprocessableEntityError {}
/**
 * 422 `actor_limit_measure_unsupported`: a `feature` measure on a feature that
 * is not consumable, or a `pricing_unit` measure over a product priced in the
 * unit by a graduated, volume or package rate, or on a `max`, `latest` or
 * `unique_count` meter.
 */
export class ActorLimitMeasureUnsupportedError extends UnprocessableEntityError {}
/**
 * 429 `consume_busy`: a consume could not take its lock in time. The client
 * already retried it after each `Retry-After` with the same transaction id;
 * this is what is left after the retries. Try again later with the same
 * transaction id, which never consumes twice; `retryAfter` says when.
 */
export class ConsumeBusyError extends RateLimitError {}
/**
 * 422 `idempotency_key_reused`: a consume, a hold or a decision repeated a
 * transaction id recorded for another call, by its `call_digest`, or for
 * another Customer, event type or attribution (pontive-spec 39, *Replay
 * bounds*; 56 §5.5). Nothing was consumed or held, and the call must not
 * run: make it again with a new transaction id.
 */
export class IdempotencyKeyReusedError extends UnprocessableEntityError {}
/**
 * 422 `idempotency_key_exhausted`: a replay of a recorded transaction id
 * more than 24 hours after its first decision, or past its third replay
 * (pontive-spec 39, *Replay bounds*; 56 §5.5). Nothing was consumed or
 * held, and the call must not run: make it again with a new transaction id.
 */
export class IdempotencyKeyExhaustedError extends UnprocessableEntityError {}

// --- installed agents (pontive-spec 57 §6.5, §8) -------------------------------------------------

/**
 * 409 `installed_agent_limit_reached`: an install, an organization agent's
 * creation or a resume would take the organization past one of its
 * installed-agent limits. `agents` is the limit's filter and `limit` its
 * cap, read from the error's details; an installation already counted is
 * never refused, and lowering a limit removes none.
 *
 * ```ts
 * try {
 *   await pontive.organizations.createAgentInstallation(org, { agent_id });
 * } catch (err) {
 *   if (err instanceof InstalledAgentLimitReachedError) return `Your plan allows ${err.limit} ${err.agents?.definer} agents`;
 *   throw err;
 * }
 * ```
 */
export class InstalledAgentLimitReachedError extends ConflictError {
  /** The limit's agents filter: its definer, and its keys or except_keys. */
  readonly agents?: OrganizationAgentFilter;
  /** The most distinct agents the filter lets the organization install. */
  readonly limit?: number;

  constructor(status: number, headers: Headers, body: unknown) {
    super(status, headers, body);
    const detail = (field: string) => this.details.find((d) => d.field === field)?.message;
    const agents = detail("agents");
    if (agents) {
      try {
        const parsed = JSON.parse(agents) as unknown;
        if (parsed && typeof parsed === "object" && typeof (parsed as { definer?: unknown }).definer === "string") {
          this.agents = parsed as OrganizationAgentFilter;
        }
      } catch {
        // A filter that is not JSON is left unset; the details keep it.
      }
    }
    const limit = Number(detail("limit"));
    if (detail("limit") !== undefined && Number.isInteger(limit) && limit >= 0) this.limit = limit;
  }
}

// --- catalog import (pontive-spec 34, Catalog templates) ------------------------------------------

/**
 * 422 `effective_at_before_rates`: the import's `effective_at` would end a
 * rate series on a rate card the instance has while the document's first rate
 * of that series starts later, leaving the series unpriced in between. For a
 * template that is any `effective_at` before the first of its version's month
 * on a card priced earlier. `param` is `effective_at`, and the message names
 * the earliest `effective_at` that leaves no gap. Refused on a dry run too; a
 * `create_only` import is never refused so.
 *
 * ```ts
 * try {
 *   await pontive.billing.catalog.import({ template, effective_at: "2026-11-20T00:00:00Z" });
 * } catch (err) {
 *   if (err instanceof EffectiveAtBeforeRatesError) return err.message; // "… use an effective_at at or after 2026-12-01T00:00:00Z"
 *   throw err;
 * }
 * ```
 */
export class EffectiveAtBeforeRatesError extends UnprocessableEntityError {}

// --- decisions (pontive-spec 56 §5.8, §8) ---------------------------------------------------------

/**
 * 503 `authorization_unavailable`: identity did not answer a decision, so
 * nothing was decided and billing was not asked. Authorization fails closed:
 * the call must not go ahead.
 */
export class AuthorizationUnavailableError extends InternalServerError {}
/**
 * 503 `entitlement_unavailable`: billing did not answer a decision after
 * authorization allowed it; `details` carry the authorization half.
 * `requireAndConsume` and `requireAndHold` throw it only when a feature's
 * `on_unavailable` does not allow the call (pontive-spec 56 §5.8).
 */
export class EntitlementUnavailableError extends InternalServerError {}

type ErrorClass = new (status: number, headers: Headers, body: unknown) => PontiveAPIError;

const STATUS: Record<number, ErrorClass> = {
  400: BadRequestError,
  401: AuthenticationError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  412: PreconditionFailedError,
  422: UnprocessableEntityError,
  429: RateLimitError,
};

/** A code's own subclass, and the status it comes with. */
const CODE = new Map<string, { status: number; kind: ErrorClass }>([
  // A project's upgrade to b2b.
  ["preview_stale", { status: 409, kind: PreviewStaleError }],
  ["organization_limit_exceeded", { status: 409, kind: OrganizationLimitExceededError }],
  ["tenancy_mode_b2b", { status: 409, kind: TenancyModeB2BError }],
  // Actor limits and consume.
  ["actor_limit_conflict", { status: 409, kind: ActorLimitConflictError }],
  ["actor_limit_quota_reached", { status: 409, kind: ActorLimitQuotaReachedError }],
  ["actor_limit_from_plan", { status: 409, kind: ActorLimitFromPlanError }],
  ["actor_limit_not_allowed", { status: 403, kind: ActorLimitNotAllowedError }],
  ["actor_limit_not_editable", { status: 403, kind: ActorLimitNotEditableError }],
  ["actor_limit_target_invalid", { status: 422, kind: ActorLimitTargetInvalidError }],
  ["actor_limit_measure_unsupported", { status: 422, kind: ActorLimitMeasureUnsupportedError }],
  ["consume_busy", { status: 429, kind: ConsumeBusyError }],
  // A transaction id billing will not replay.
  ["idempotency_key_reused", { status: 422, kind: IdempotencyKeyReusedError }],
  ["idempotency_key_exhausted", { status: 422, kind: IdempotencyKeyExhaustedError }],
  // Installed agents.
  ["installed_agent_limit_reached", { status: 409, kind: InstalledAgentLimitReachedError }],
  // The catalog import.
  ["effective_at_before_rates", { status: 422, kind: EffectiveAtBeforeRatesError }],
  // Decisions.
  ["authorization_unavailable", { status: 503, kind: AuthorizationUnavailableError }],
  ["entitlement_unavailable", { status: 503, kind: EntitlementUnavailableError }],
]);

/**
 * `Retry-After` in seconds: a number of seconds, or an HTTP date counted from
 * now; unset when absent or unreadable.
 *
 * @internal
 */
export function retryAfterSeconds(headers: Headers | undefined): number | undefined {
  const ra = headers?.get("retry-after")?.trim();
  if (!ra) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs) && secs >= 0) return secs;
  const at = Date.parse(ra);
  if (!Number.isNaN(at)) return Math.max(at - Date.now(), 0) / 1000;
  return undefined;
}

/** A call that got no answer: a network failure, a timeout or an abort. */
export class PontiveConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PontiveConnectionError";
  }
}
