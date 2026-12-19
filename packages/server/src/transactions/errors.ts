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
