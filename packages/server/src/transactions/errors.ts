import type { ActorLimitReached, Decision, MeteredEntitlement } from "../management/generated/types";

/**
 * What `requireAndConsume` and `requireAndHold` throw when a decision refuses
 * (pontive-spec 56 §6.1), each with the decision attached. A refusal by an
 * approval throws the approval errors (`ApprovalRequiredError` and its
 * siblings, pontive-spec 51 §7.2). The errors carry the coarse answer only:
 * an explanation is never put into one (56 §7.4).
 */

/** Why an entitlement half refused (pontive-spec 39, *Check, list, consume*). */
export type EntitlementRefusalReason =
  | "not_entitled"
  | "allowance_exhausted"
  | "balance_exhausted"
  | "access_restricted"
  | "budget_reached"
  | "actor_limit_reached"
  | (string & {});

/** Why the authorization half refused (pontive-spec 56 §5.3). */
export type AuthorizationRefusalReason = "not_permitted" | "delegation_inactive" | "outside_organization" | (string & {});

/**
 * The authorization half refused (`refused_by: authorization`): the
 * principal does not hold the permission on the object (`not_permitted`,
 * with `refusedSide` naming the side of a delegation that refused), its
 * delegation is no longer live (`delegation_inactive`), or the object is
 * outside the token's organization (`outside_organization`). Nothing was
 * consumed or held. The middleware answers `403 insufficient_permission`.
 */
export class AuthorizationRefusedError extends Error {
  readonly code = "authorization_refused";
  readonly refusedBy = "authorization";
  readonly reason: AuthorizationRefusalReason;
  /** For `not_permitted` on a delegated principal: `subject` (the user), `actor` (the agent) or `both`. */
  readonly refusedSide: "subject" | "actor" | "both" | null;

  constructor(readonly decision: Decision) {
    const reason = decision.reason ?? decision.authorization?.reason ?? "not_permitted";
    super(`pontive: refused by authorization: ${reason}`);
    this.name = "AuthorizationRefusedError";
    this.reason = reason;
    this.refusedSide = decision.authorization?.refused_side ?? null;
  }
}

/**
 * The entitlement half refused (`refused_by: entitlement`): the Customer may
 * not pay for the call, by `reason`. `limit` is the limit that refused: on
 * `actor_limit_reached` the actor limit, otherwise the feature's metered
 * limit as read, or null. Nothing was consumed or held. The middleware
 * answers `402` with `{ "error": { "code": reason, "limit" } }`.
 */
export class EntitlementRefusedError extends Error {
  readonly code = "entitlement_refused";
  readonly refusedBy = "entitlement";
  readonly reason: EntitlementRefusalReason;
  readonly limit: MeteredEntitlement | ActorLimitReached | null;
  /** The refusing feature: the hold's refusing line's, else the decision's own. */
  readonly feature: string | undefined;

  constructor(
    readonly decision: Decision,
    feature?: string,
  ) {
    const entitlement = decision.entitlement as { reason?: string | null; limit?: unknown; feature?: string | null } | null | undefined;
    const reason = decision.reason ?? entitlement?.reason ?? "not_entitled";
    super(`pontive: refused by entitlement: ${reason}`);
    this.name = "EntitlementRefusedError";
    this.reason = reason;
    this.limit = (entitlement?.limit ?? null) as MeteredEntitlement | ActorLimitReached | null;
    this.feature = entitlement?.feature ?? feature;
  }

  /** The actor limit that refused, on `actor_limit_reached`; null otherwise. */
  get actorLimit(): ActorLimitReached | null {
    return this.reason === "actor_limit_reached" && this.limit ? (this.limit as ActorLimitReached) : null;
  }
}

/**
 * The token was not granted a scope the route needs (pontive-spec 56 D7).
 * Scopes are tested before the decision is asked, so nothing was asked,
 * consumed or held. The middleware answers `403 insufficient_scope`.
 */
export class InsufficientScopeError extends Error {
  readonly code = "insufficient_scope";

  constructor(
    /** The scopes the token lacks. */
    readonly scopes: string[],
  ) {
    super(`pontive: insufficient_scope: the token lacks ${scopes.join(", ")}`);
    this.name = "InsufficientScopeError";
  }
}

/**
 * A decision without a `transactionId`. It is required and never generated:
 * a retry repeats it, so a call never pays twice (pontive-spec 33). Nothing
 * was asked. The middleware answers `400 transaction_id_required`; an MCP
 * paid tool, a tool error asking for an `idempotency_key` argument
 * (pontive-spec 56 §6.2).
 */
export class TransactionIdRequiredError extends TypeError {
  readonly code = "transaction_id_required";

  constructor(message = "pontive: transactionId is required: one per call, stable across its retries") {
    super(message);
    this.name = "TransactionIdRequiredError";
  }
}

/**
 * A call that cannot be decided as sent, for a reason its caller can fix
 * (pontive-spec 56 §6.1, §6.2): `message` says what to change, in words
 * written for the caller, and `cause`, when set, what was found, for the
 * log. Nothing was asked.
 *
 * The SDK throws one only where the caller's own values are at fault: a
 * transaction id that is not 1 to 128 printable ASCII characters, an MCP
 * tool call's `idempotency_key` argument, or the transaction id made from
 * its session, out of those bounds, and arguments or approval details RFC
 * 8785 cannot canonicalize, such as a number outside an IEEE 754 double.
 * Any other `TypeError`, such as options without a `permission`, is the
 * server's own to fix. A function of the Express middleware's options or of
 * an MCP paid tool's map throws one to tell its caller what to change:
 *
 * ```ts
 * resource: (req) => {
 *   if (!req.params.id) throw new CallerError("call again with an invoice id");
 *   return { type: "invoice", id: req.params.id };
 * },
 * ```
 *
 * Every answer says its `message` alike: the middleware and
 * `decisionErrorResponse` `400` `{ "error": { "code": "invalid_request",
 * "message" } }`, and an MCP paid tool the tool error `The tool
 * "pay_invoice" was not run: it could not be decided: {message}.`. No
 * answer carries the cause's text, nor any other error's, which may quote
 * what the caller sent or name the server's code. Write `message` yourself,
 * a clause, lowercase and with no final period, never from an error's text
 * or a value the caller sent; empty, the answer is invalid_request's own
 * words, "The call could not be decided as sent.".
 */
export class CallerError extends TypeError {
  readonly code = "invalid_request";

  constructor(message = "", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CallerError";
  }
}

/** What the decision route takes as a transaction id. */
const TRANSACTION_ID_FORM = "1 to 128 printable ASCII characters";
/** What RFC 8785 refuses in a document JSON can hold. */
const UNCANONICAL = "a member is named twice, a number is out of range, or a string is not UTF-8";

/**
 * The words of each {@link CallerError} the SDK throws, the same in every
 * Pontive server SDK, each written once and never with a value the caller
 * sent. @internal
 */
export const CALLER_MESSAGES = {
  /** A transaction id the decision route would refuse, wherever the server read it from. */
  transactionId: `the call's transaction id is not ${TRANSACTION_ID_FORM}`,
  /**
   * A tool call's transaction id the decision route would refuse, read from
   * its `idempotency_key` argument or made from its session: one the caller
   * fixes with a key of its own. Pontive Tollgate's words.
   */
  idempotencyKey: `the call's transaction id is invalid; call again with an idempotency_key argument of ${TRANSACTION_ID_FORM}`,
  /** A call's arguments RFC 8785 refuses. */
  argumentsCanonical: `the call's arguments cannot be canonicalized: ${UNCANONICAL}`,
  /** An approval's details RFC 8785 refuses. */
  detailsCanonical: `the call's details cannot be canonicalized: ${UNCANONICAL}`,
} as const;

/** invalid_request's message for a call that cannot be decided as sent, whatever made it so. @internal */
export const INVALID_REQUEST_MESSAGE = "The call could not be decided as sent.";

/** The longest transaction id the decision route takes. */
const MAX_TRANSACTION_ID = 128;

/**
 * Why the decision route would refuse a transaction id that is not empty,
 * for the log; undefined when it would take it: 1 to 128 printable ASCII
 * characters. @internal
 */
export function transactionIdProblem(id: string): string | undefined {
  if (id.length > MAX_TRANSACTION_ID) return `it is ${id.length} characters, more than ${MAX_TRANSACTION_ID}`;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return `its character ${i} is not printable ASCII`;
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Why the authorization half refused, in words, for a tool error or a log. */
export function authorizationRefusalText(reason: string | null | undefined, refusedSide: string | null | undefined): string {
  switch (reason) {
    case "not_permitted":
      switch (refusedSide) {
        case "subject":
          return "the user does not hold the permission";
        case "actor":
          return "the agent does not hold the permission";
        case "both":
          return "neither the user nor the agent holds the permission";
        default:
          return "the caller does not hold the permission";
      }
    case "delegation_inactive":
      return "the user's delegation to the agent is no longer active";
    case "outside_organization":
      return "the resource is outside the token's organization";
    default:
      return `refused (${reason ?? "not_permitted"})`;
  }
}

/** Why the entitlement half refused, in words: the reason and the limit, never an explanation (pontive-spec 56 §6.2). */
export function entitlementRefusalText(reason: string | null | undefined, limit: unknown, feature: string | undefined): string {
  const f = feature ?? "the feature";
  const l = (limit && typeof limit === "object" ? limit : {}) as Record<string, unknown>;
  switch (reason) {
    case "actor_limit_reached": {
      const target = (l.target && typeof l.target === "object" ? l.target : {}) as Record<string, unknown>;
      const measure = (l.measure && typeof l.measure === "object" ? l.measure : {}) as Record<string, unknown>;
      const actorType = str(target.actor_type);
      const who = actorType ? actorType.replace(/_/g, " ") : target.type === "third_party_clients" ? "third-party client" : "actor";
      const unit = str(measure.feature) ?? str(measure.pricing_unit) ?? f;
      return `limit reached for this ${who} (${str(l.used) ?? "?"} of ${str(l.allowance) ?? "?"} ${unit})`;
    }
    case "allowance_exhausted":
      return str(l.allowance) ? `allowance used up (${str(l.used) ?? "?"} of ${str(l.allowance)} ${f})` : `allowance used up for ${f}`;
    case "balance_exhausted":
      return `the balance for ${f} is used up`;
    case "budget_reached":
      return `the budget for ${f} is reached`;
    case "not_entitled":
      return `the plan does not include ${f}`;
    case "access_restricted":
      return `access to ${f} is restricted`;
    default:
      return `refused (${reason ?? "not_entitled"})`;
  }
}

/** The text of an MCP tool error for a refused decision (pontive-spec 56 §6.2). */
export function refusalToolText(tool: string, why: string): string {
  return `The tool "${tool}" was not run: ${why}.`;
}
