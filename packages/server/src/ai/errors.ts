import { entitlementRefusalText, type EntitlementRefusalReason } from "../transactions/errors";
import type { ActorLimitReached, CreateHoldResponse, MeteredEntitlement, SchemaIssue } from "../management/generated/types";

/** The errors the metered client throws from its `fetch` (pontive-spec 57 §7.3, §8). */

/** Finds an error of `type` in `err` or its `cause` chain, as an SDK that wraps fetch's errors leaves it. */
function inChain<T>(err: unknown, type: abstract new (...args: never[]) => T): T | undefined {
  for (let e = err, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof type) return e;
  }
  return undefined;
}

/**
 * The hold for an LLM call was refused, so the provider was never called
 * (pontive-spec 57 §7.4, step 2). `decision` is the hold's answer: `reason`,
 * `limit` (the refusing line's metered limit, or the actor limit on
 * `actor_limit_reached`) and `warnings`.
 *
 * Thrown from the metered `fetch`. The OpenAI and Anthropic SDKs retry an
 * error their `fetch` throws and then wrap it in their `APIConnectionError`
 * with this as its `cause`, so find it with {@link MeteredCallRefusedError.from}:
 *
 * ```ts
 * try {
 *   await anthropic.messages.create({ model, max_tokens: 1024, messages });
 * } catch (err) {
 *   const refused = MeteredCallRefusedError.from(err);
 *   if (refused) return outOfCredits(refused.reason, refused.limit);
 *   throw err;
 * }
 * ```
 *
 * The SDK's retries of a refused call are answered with the same error,
 * without asking billing again.
 */
export class MeteredCallRefusedError extends Error {
  readonly code = "metered_call_refused";
  /** `allowance_exhausted`, `balance_exhausted`, `actor_limit_reached`, `not_entitled`, `budget_reached`, … */
  readonly reason: EntitlementRefusalReason;
  /** The refusing line's feature. */
  readonly feature: string | null;
  /** The refusing line's metered limit as read; on `actor_limit_reached`, the actor limit that refused. */
  readonly limit: MeteredEntitlement | ActorLimitReached | null;
  /** Attribution billing dropped (`invalid_actor`), and the like. */
  readonly warnings: SchemaIssue[];

  constructor(
    /** The hold's answer. */
    readonly decision: CreateHoldResponse,
    /** The call's transaction id. */
    readonly transactionId: string,
  ) {
    const reason = decision.reason ?? "not_entitled";
    super(`pontive: the LLM call was refused: ${entitlementRefusalText(reason, decision.limit, decision.feature ?? undefined)}`);
    this.name = "MeteredCallRefusedError";
    this.reason = reason;
    this.feature = decision.feature ?? null;
    this.limit = decision.limit ?? null;
    this.warnings = decision.warnings ?? [];
  }

  /** The refusal in `err` or its `cause` chain, where a provider SDK puts it; undefined when there is none. */
  static from(err: unknown): MeteredCallRefusedError | undefined {
    return inChain(err, MeteredCallRefusedError);
  }
}

/**
 * With `strict: true`, a request on a metered path that the client could not
 * read (a body that is not JSON, a streamed body, no model), so could not
 * meter. It was not sent. Without `strict` it passes through unmetered, with
 * a warning the first time.
 */
export class UnmeteredCallError extends Error {
  readonly code = "unmetered_call";

  constructor(
    /** Why the request could not be metered. */
    readonly why: string,
    /** The request's URL. */
    readonly url: string,
  ) {
    super(`pontive: strict: the LLM call to ${url} was not sent: ${why}`);
    this.name = "UnmeteredCallError";
  }

  /** The error in `err` or its `cause` chain; undefined when there is none. */
  static from(err: unknown): UnmeteredCallError | undefined {
    return inChain(err, UnmeteredCallError);
  }
}
