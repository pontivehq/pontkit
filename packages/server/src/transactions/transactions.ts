import { approvalDigest, approvalErrorOf, ApprovalError, clampSummary, NumberOutOfRangeError } from "../approval";
import { backoff, type Core, type RequestOptions } from "../management/core";
import { ConsumeBusyError, EntitlementUnavailableError, type ErrorDetail } from "../management/errors";
import { Transactions as GeneratedTransactions } from "../management/generated/namespaces";
import type {
  ConsumeEntitlementRequest,
  CreateHoldResponse,
  Decision,
  DecisionAuthorization,
  DecisionLine,
  DecisionRequest,
  SettleLineInput,
} from "../management/generated/types";
import {
  attributionFromToken,
  decimal,
  required,
  wireAttribution,
  type EntitlementsApi,
  type TokenPrincipal,
  type UsagePropertyValue,
} from "../management/usage";
import { OnUnavailableMemory, payerOf, wirePayer, type Payer } from "./availability";
import { BackgroundQueue } from "./background";
import { callDigest, type DecisionCall } from "./call";
import {
  AuthorizationRefusedError,
  CALLER_MESSAGES,
  CallerError,
  EntitlementRefusedError,
  InsufficientScopeError,
  TransactionIdRequiredError,
  transactionIdProblem,
} from "./errors";
import { HoldSettler, type HoldsApi } from "./holds";

/**
 * One decision for a paid call (pontive-spec 56 §5, §6.1): may this call
 * proceed, and is it paid for. `requireAndConsume` asks `POST /v1/transactions/authorize`
 * for the authorization half and the consume together; `requireAndHold` does
 * the same in `hold` mode, for a call priced after it runs, and returns a
 * handle that settles the actual usage or releases the hold.
 *
 * - **Scopes first** (56 D7): `scopes` are tested against the verified token
 *   before anything is asked; one missing throws {@link InsufficientScopeError}.
 * - **Always asked** (56 D8): there is no local pass from the token's claims.
 *   A revocation stops a paid call within seconds.
 * - **A call its caller can fix throws {@link CallerError}**, before anything
 *   is asked: a `transactionId` that is not 1 to 128 printable ASCII
 *   characters, or a `call`'s arguments or an approval's details RFC 8785
 *   cannot canonicalize. Its `message` says what to change, and every
 *   answer says it. Any other `TypeError`, such as options without a
 *   `permission`, is the server's own.
 * - **A refusal throws**, the decision attached: {@link AuthorizationRefusedError},
 *   the approval errors (`ApprovalRequiredError` and its siblings, 51 §7.2),
 *   {@link EntitlementRefusedError}. `consume_busy` is retried after its
 *   `Retry-After` up to `deadline`, then thrown as `ConsumeBusyError`.
 * - **Billing down** (56 §5.8): when billing does not answer after
 *   authorization allowed, each feature's `on_unavailable`, last seen in a
 *   check, consume or hold answer for the same Customer, decides. `allow` on
 *   every feature lets the call go ahead, and its usage is recorded once
 *   billing answers, by billing's record-only consume, which records without
 *   deciding: in `consume` mode under the call's `transaction_id`, in `hold`
 *   mode one per settled line under `{transaction_id}:{n}`, the ids a write
 *   that landed recorded, so the usage is recorded once, then a release by
 *   `transaction_id` of any hold that landed, so it never expires at its
 *   held amounts. Anything else, a feature never seen included, throws
 *   `EntitlementUnavailableError`.
 * - **The same call, soon, and rarely** (56 §5.5, 58 §12 finding 1): every
 *   decision sends the `call` it pays for as `call_digest`, a tool's name
 *   and arguments or a route's method and path template with its details. A
 *   transaction id first decided for another call throws
 *   `IdempotencyKeyReusedError`; one replayed more than 3 times, or 24 hours
 *   after its first decision, `IdempotencyKeyExhaustedError`. Both are 422,
 *   nothing is consumed or held, and the call must not run: send it again
 *   with a new key.
 * - **Off the response path:** a hold's settle and release, the release of a
 *   refused retry's hold, and usage owed while billing was down are sent in
 *   the background, retried until billing answers. `flush()` waits for them,
 *   and `close()` as the process shuts down.
 *
 * One credential: a secret key with the `decision` role, the same one
 * `pontive.usage.fromToken` and `pontive.entitlements.fromToken` use.
 *
 * ```ts
 * const d = await pontive.transactions.requireAndConsume(principal, {
 *   permission: "invoice_pay",
 *   resource: { type: "invoice", id: invoiceId },
 *   feature: "ai_credits", quantity: 12,
 *   transactionId: req.get("Idempotency-Key")!,
 *   call: { name: "POST /invoices/{id}/pay", arguments: req.body },
 *   approval: { summary: `Pay invoice ${invoiceId}`, details: req.body },
 * });
 * // d.allowed is true here; a refusal throws
 * ```
 */

/**
 * The principal a decision is asked for: the one the resource-server
 * middleware verified. Every `Principal` from `@pontive/server/resource-server`
 * is one.
 */
export interface DecisionPrincipal extends TokenPrincipal {
  /** The access token the resource server was called with: sent as the decision's `token`, never logged. */
  token: string;
  /** The token's granted scopes, which `scopes` are tested against. */
  scopes: string[];
  /**
   * The API's identifier the token was verified for, the resource server's
   * `resource`: sent as the decision's `audience`, so Pontive refuses a token
   * minted for another API of the instance too, `invalid_token` (pontive-spec
   * 58 §12 finding 2). Every `Principal` the resource server verified has it.
   */
  audience?: string;
}

/** What both forms of a decision take. */
export interface DecisionOptions {
  /** The customer's permission key, as AuthZEN's `action.name`. A tool gate's is the scope. */
  permission: string;
  /** The object the permission is checked on. A tool gate's is `{ type: "sys_api", id: "api_…" }`. */
  resource: { type: string; id: string };
  /**
   * The call's `transaction_id`: one per call, stable across its retries,
   * unique in the instance. Required, never generated: a retry repeats it, so
   * it never pays twice, within billing's replay bounds: the same `call`, at
   * most 3 times within 24 hours.
   */
  transactionId: string;
  /**
   * The call the decision pays for: a tool's name and its arguments as
   * sent, or a route's method and path template, `POST /v1/invoices/{id}/pay`,
   * and its details, by default its path parameters and query
   * ({@link routeCall}). Its digest is sent as `call_digest`, and a replay of
   * `transactionId` for another call is refused `idempotency_key_reused`
   * (pontive-spec 56 §5.1, 58 §12 finding 1). Required: the Express
   * middlewares name the route's, and `withToolScopes` the tool call's.
   */
  call: DecisionCall;
  /** Scopes the token must have been granted, tested before anything is asked (56 D7). */
  scopes?: string[];
  /**
   * What an approver sees and what binds a one-call approval, where an
   * approval rule gates the call (pontive-spec 51 §7.1): `summary`, 1 to 200
   * characters, and `details`, digested here ({@link approvalDigest}) and
   * never sent.
   */
  approval?: { summary?: string; details?: unknown };
  /** The `cus_` id of the Customer that pays. Default: the token's organization's. */
  customerId?: string;
  /**
   * Milliseconds within which a `429 consume_busy` is retried after its
   * `Retry-After`, with the same `transactionId`. Default 10 000.
   */
  deadline?: number;
  /**
   * Told when something sent in the background is given up: a settle or
   * release billing refused or never answered in time, or usage owed while
   * billing was down that it could not record. Default: a warning on the
   * console.
   */
  onBackgroundError?: (err: unknown, call: BackgroundCall) => void;
}

/** `requireAndConsume`'s options: a known quantity of one feature. */
export interface RequireAndConsumeOptions extends DecisionOptions {
  /** The feature's key: one feature on a `count` or `sum` meter. */
  feature: string;
  /** A decimal; 1 when unset. */
  quantity?: number | string;
  /** The usage event's type; required when the feature's meter has several. */
  eventType?: string;
  properties?: Record<string, UsagePropertyValue>;
}

/** One line of a hold: a feature and the most the call can use of it. */
export interface DecisionHoldLine {
  feature: string;
  /** The worst case, a decimal above zero. */
  quantity: number | string;
  /** An estimate, which `near_limit` weighs at `estimateMargin`. */
  estimated?: boolean;
  /** Required when the feature's meter has several event types. */
  eventType?: string;
  properties?: Record<string, UsagePropertyValue>;
}

/** `requireAndHold`'s options: the worst case of a call priced after it runs. */
export interface RequireAndHoldOptions extends DecisionOptions {
  /** 1 to 10 lines, decided together: every line held, or none. */
  lines: DecisionHoldLine[];
  /** Seconds the hold lives unsettled before it expires at its held amounts, 30 to 3600. Default: billing's, 600. */
  holdTtl?: number;
  /** A decimal at or above zero: `near_limit` is true when the hold would have been refused had each estimated line been `1 + estimateMargin` times its quantity. */
  estimateMargin?: number | string;
}

/** The actual usage of one line, for `settle`: it may exceed what was held, and is recorded as reported. */
export interface SettleLine {
  feature: string;
  quantity: number | string;
  /** Merged over the held line's. */
  properties?: Record<string, UsagePropertyValue>;
}

/** What a background job was, for `onBackgroundError`. */
export interface BackgroundCall {
  /**
   * `record_only` is the late write of a call that went ahead while billing
   * did not answer; `hold_and_settle` settles a replayed hold whose answer
   * named no hold.
   */
  kind: "settle" | "release" | "release_by_transaction" | "record_only" | "hold_and_settle";
  transactionId: string;
  holdId?: string;
}

/**
 * An allowed decision. `entitlement_unavailable` is set by the SDK, never by
 * the API: billing did not answer, the features' `on_unavailable` allowed the
 * call, and the usage is sent once billing answers (56 §5.8); `entitlement`
 * is then null.
 */
export type AllowedDecision = Decision & { allowed: true; entitlement_unavailable?: true };

/**
 * A held call: what `requireAndHold` returns. Call `settle` with the actual
 * usage after the call ran, or `release` when it did not; either is sent in
 * the background and returns at once. Only the first of them counts. Left
 * unsettled, the hold expires at its held amounts.
 */
export class HeldCall {
  private outcome: Promise<void> | undefined;

  /** @internal */
  constructor(
    /** The decision, allowed. */
    readonly decision: AllowedDecision,
    /** The hold's `hold_…` id; null when billing did not answer and the call went ahead on `on_unavailable`. */
    readonly holdId: string | null,
    /** When the hold expires unsettled, RFC 3339; null when there is no hold. */
    readonly expiresAt: string | null,
    private readonly send: { settle: (lines: SettleLineInput[]) => Promise<void>; release: () => Promise<void> },
  ) {}

  /** Whether `settle` or `release` was called. */
  get closed(): boolean {
    return this.outcome !== undefined;
  }

  /**
   * Records the call's actual usage, once: one usage event per line named,
   * `{transaction_id}:{n}`, attributed as the hold. A held line left out
   * records nothing. Sent in the background: the returned promise resolves
   * when billing answered or the settle was given up, and never rejects, so
   * there is no need to await it on the response path.
   */
  settle(lines: SettleLine[]): Promise<void> {
    if (this.outcome) return this.outcome;
    const wire = lines.map((l) => {
      required(l?.feature, "feature");
      return { feature: l.feature, quantity: decimal(l.quantity)!, ...(l.properties ? { properties: l.properties } : {}) };
    });
    this.outcome = this.send.settle(wire);
    return this.outcome;
  }

  /** Releases the hold, which records nothing: the call did not run. Sent in the background, as `settle` is. */
  release(): Promise<void> {
    if (this.outcome) return this.outcome;
    this.outcome = this.send.release();
    return this.outcome;
  }
}

/** How long usage owed while billing was down is retried: ingest's synchronous duplicate window. */
const OWED_RETRY_MS = 24 * 60 * 60_000;
/** Billing's default hold TTL, in seconds. */
const DEFAULT_HOLD_TTL_S = 600;
const DEFAULT_DEADLINE_MS = 10_000;

/** What `pontive.transactions` shares with the rest of the client. @internal */
export interface TransactionsDeps {
  entitlements: EntitlementsApi & { holds: HoldsApi };
  memory: OnUnavailableMemory;
  queue: BackgroundQueue;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  warn?: (message: string) => void;
}

/**
 * `pontive.transactions`: the generated `authorize`, and `requireAndConsume` and
 * `requireAndHold` over it (pontive-spec 56 §6.1).
 */
export class Transactions extends GeneratedTransactions {
  private readonly deps: TransactionsDeps;
  private readonly holds: HoldSettler;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly warn: (message: string) => void;

  /** @internal */
  constructor(core: Core, deps: TransactionsDeps) {
    super(core);
    this.deps = deps;
    this.holds = new HoldSettler(deps.entitlements.holds, deps.queue, deps.memory, (body, opts) =>
      deps.entitlements.consume(body, opts),
    );
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.warn = deps.warn ?? ((message) => console.warn(message));
  }

  /**
   * Decides a call whose quantity is known before it runs, and consumes it
   * when allowed. Resolves with the allowed decision; throws on a refusal
   * (see {@link Transactions}).
   */
  async requireAndConsume(
    principal: DecisionPrincipal,
    options: RequireAndConsumeOptions,
    requestOptions?: RequestOptions,
  ): Promise<AllowedDecision> {
    required(options?.feature, "feature");
    this.precheck(principal, options);
    const payer = payerOf(options.customerId, principal.orgId);
    const quantity = decimal(options.quantity);
    const digest = await callDigest(options.call);
    const body: DecisionRequest = {
      ...(await this.common(principal, options, digest)),
      mode: "consume",
      feature: options.feature,
      ...(quantity !== undefined ? { quantity } : {}),
      ...(options.eventType ? { event_type: options.eventType } : {}),
      ...(options.properties ? { properties: options.properties } : {}),
    };

    let decision: Decision;
    try {
      decision = await this.send(body, options.deadline, requestOptions);
    } catch (err) {
      const allowed = this.unavailable(err, payer, [options.feature], options);
      if (!allowed) throw err;
      // Billing did not answer and the feature allows it: the usage is owed, recorded once billing answers.
      const owed: ConsumeEntitlementRequest = {
        ...wirePayer(payer!),
        feature: options.feature,
        ...(quantity !== undefined ? { quantity } : {}),
        transaction_id: options.transactionId,
        // Billing compares it with the digest a consume that did land kept.
        call_digest: digest,
        ...(options.eventType ? { event_type: options.eventType } : {}),
        ...(options.properties ? { properties: options.properties } : {}),
        ...wireAttribution(attributionFromToken(principal)),
      };
      const onError = this.reporter(options, options.transactionId);
      void this.holds.recordConsume(payer!, owed, { until: this.now() + OWED_RETRY_MS, onError: (e) => onError(e, "record_only") });
      return allowed;
    }

    this.deps.memory.rememberAnswer(payer, options.feature, decision.entitlement);
    if (decision.allowed === true) return decision as AllowedDecision;
    throw this.refusal(decision, options.feature);
  }

  /**
   * Decides a call priced after it runs: holds the worst case of `lines` and
   * resolves with a {@link HeldCall} to settle the actual usage or release
   * the hold. Throws on a refusal; on a refusal by authorization it also
   * releases, in the background, any hold a lost first attempt left for this
   * `transactionId` (56 §5.5).
   */
  async requireAndHold(principal: DecisionPrincipal, options: RequireAndHoldOptions, requestOptions?: RequestOptions): Promise<HeldCall> {
    if (!Array.isArray(options?.lines) || options.lines.length === 0) throw new TypeError("pontive: lines are required");
    this.precheck(principal, options);
    const payer = payerOf(options.customerId, principal.orgId);
    const lines: DecisionLine[] = options.lines.map(wireLine);
    const margin = decimal(options.estimateMargin);
    const digest = await callDigest(options.call);
    const body: DecisionRequest = {
      ...(await this.common(principal, options, digest)),
      mode: "hold",
      lines,
      ...(options.holdTtl !== undefined ? { hold_ttl: options.holdTtl } : {}),
      ...(margin !== undefined ? { estimate_margin: margin } : {}),
    };
    const features = lines.map((l) => l.feature!);
    const ttlMs = (options.holdTtl ?? DEFAULT_HOLD_TTL_S) * 1000;
    const onError = this.reporter(options, options.transactionId);

    let decision: Decision;
    try {
      decision = await this.send(body, options.deadline, requestOptions);
    } catch (err) {
      const allowed = this.unavailable(err, payer, features, options);
      if (!allowed) throw err;
      // Billing did not answer and every line allows it: the settle is recorded once billing answers, or what may have landed released.
      const hold = {
        ...wirePayer(payer!),
        transaction_id: options.transactionId,
        // Each late line carries it, and billing compares it with the digest a hold that did land kept.
        call_digest: digest,
        lines,
        ...(options.holdTtl !== undefined ? { ttl: options.holdTtl } : {}),
        ...wireAttribution(attributionFromToken(principal)),
      };
      return new HeldCall(allowed, null, null, {
        settle: (settled) =>
          this.holds.recordHeld(payer!, hold, settled, {
            until: this.now() + OWED_RETRY_MS,
            onError: (e) => onError(e, "record_only"),
          }),
        release: () =>
          this.holds.releaseByTransaction(payer!, options.transactionId, {
            until: this.now() + ttlMs,
            onError: (e) => onError(e, "release_by_transaction"),
          }),
      });
    }

    const entitlement = decision.entitlement as CreateHoldResponse | null | undefined;
    this.deps.memory.rememberAnswer(payer, undefined, entitlement);
    if (decision.allowed !== true) {
      if (decision.refused_by === "authorization" && payer) {
        // A retry after a lost answer may have left the first attempt's hold held: release it.
        void this.holds.releaseByTransaction(payer, options.transactionId, {
          until: this.now() + ttlMs,
          onError: (e) => onError(e, "release_by_transaction"),
        });
      }
      throw this.refusal(decision, features[0]);
    }

    const held = entitlement?.hold ?? null;
    const holdId = held?.hold_id || null;
    const expiresAt = held?.expires_at ?? null;
    const until = (expiresAt && Date.parse(expiresAt)) || this.now() + ttlMs;
    return new HeldCall(decision as AllowedDecision, holdId, expiresAt, {
      settle: (settled) =>
        holdId
          ? this.holds.settle(holdId, settled, { until, onError: (e) => onError(e, "settle", holdId) })
          : // A replay that named no hold: the same lines answer the held one, which is then settled.
            this.holds.holdAndSettle(payer!, { ...wirePayer(payer!), transaction_id: options.transactionId, call_digest: digest, lines }, settled, {
              until,
              onError: (e) => onError(e, "hold_and_settle"),
            }),
      release: () =>
        holdId
          ? this.holds.release(holdId, { until, onError: (e) => onError(e, "release", holdId) })
          : this.holds.releaseByTransaction(payer!, options.transactionId, {
              until,
              onError: (e) => onError(e, "release_by_transaction"),
            }),
    });
  }

  /** Waits for everything sent in the background: settles, releases and usage owed. Never rejects. */
  flush(): Promise<void> {
    return this.deps.queue.flush();
  }

  /** Refuses further background work, then flushes. Call it as the process shuts down. */
  close(): Promise<void> {
    return this.deps.queue.close();
  }

  // --- internals ------------------------------------------------------------

  /**
   * The transaction id is required, and one the decision route would refuse
   * is the caller's to fix; the scopes are tested before anything is asked.
   */
  private precheck(principal: DecisionPrincipal, options: DecisionOptions): void {
    if (typeof options?.transactionId !== "string" || !options.transactionId) throw new TransactionIdRequiredError();
    const problem = transactionIdProblem(options.transactionId);
    if (problem) throw new CallerError(CALLER_MESSAGES.transactionId, { cause: new TypeError(`transactionId: ${problem}`) });
    required(options.permission, "permission");
    required(options.resource?.type, "resource.type");
    required(options.resource?.id, "resource.id");
    required(options.call?.name, "call.name");
    required(principal?.token, "principal.token");
    const granted = new Set(principal.scopes ?? []);
    const missing = (options.scopes ?? []).filter((scope) => !granted.has(scope));
    if (missing.length) throw new InsufficientScopeError(missing);
  }

  /** What both modes send: the API the token was verified for as `audience`, and the call's digest as `call_digest`. */
  private async common(principal: DecisionPrincipal, options: DecisionOptions, digest: string): Promise<DecisionRequest> {
    const approval = options.approval ? await wireApproval(options.approval) : undefined;
    return {
      token: principal.token,
      ...(principal.audience ? { audience: principal.audience } : {}),
      permission: options.permission,
      resource: { type: options.resource.type, id: options.resource.id },
      ...(approval ? { approval } : {}),
      transaction_id: options.transactionId,
      call_digest: digest,
      ...(options.customerId ? { customer_id: options.customerId } : {}),
    };
  }

  /** Asks the route; a `consume_busy` is asked again after its `Retry-After`, up to the deadline. */
  private async send(body: DecisionRequest, deadline: number | undefined, requestOptions: RequestOptions | undefined): Promise<Decision> {
    const until = this.now() + (deadline ?? DEFAULT_DEADLINE_MS);
    for (let attempt = 0; ; attempt++) {
      try {
        // The SDK does its own retrying: only consume_busy is asked again, and only until the deadline.
        return await this.authorize(body, { ...requestOptions, maxRetries: 0 });
      } catch (err) {
        if (!(err instanceof ConsumeBusyError)) throw err;
        const wait = backoff(attempt, err.headers);
        if (this.now() + wait > until) throw err;
        await this.sleep(wait);
      }
    }
  }

  /**
   * The allowed decision a billing outage stands for, or undefined when the
   * error is anything else or a feature's `on_unavailable` does not allow it:
   * authorization must have allowed, and every feature must have last been
   * seen `allow` for this payer.
   */
  private unavailable(err: unknown, payer: Payer | undefined, features: string[], options: DecisionOptions): AllowedDecision | undefined {
    if (!(err instanceof EntitlementUnavailableError)) return undefined;
    const authorization = authorizationFromDetails(err.details);
    if (!authorization.allowed || !this.deps.memory.allows(payer, features)) return undefined;
    return {
      object: "decision",
      allowed: true,
      refused_by: null,
      reason: null,
      transaction_id: options.transactionId,
      customer_id: options.customerId ?? null,
      principal: null,
      authorization,
      entitlement: null,
      explanation: null,
      entitlement_unavailable: true,
    };
  }

  /** The error a refused decision throws, the decision attached. */
  private refusal(decision: Decision, feature: string | undefined): Error {
    if (decision.refused_by === "entitlement") return new EntitlementRefusedError(decision, feature);
    if (decision.refused_by === "approval") {
      const authorization = { ...decision.authorization, reason: decision.reason ?? decision.authorization?.reason };
      const err =
        approvalErrorOf(authorization) ??
        new ApprovalError(authorization.reason ?? "approval_required", undefined, `approval refused: ${authorization.reason}`);
      err.decision = decision;
      return err;
    }
    return new AuthorizationRefusedError(decision);
  }

  /** The caller's `onBackgroundError`, or a warning. */
  private reporter(options: DecisionOptions, transactionId: string) {
    return (err: unknown, kind: BackgroundCall["kind"], holdId?: string) => {
      const call: BackgroundCall = { kind, transactionId, ...(holdId ? { holdId } : {}) };
      if (options.onBackgroundError) {
        options.onBackgroundError(err, call);
        return;
      }
      const what = holdId ? `hold ${holdId}` : `transaction ${transactionId}`;
      this.warn(`[pontive] the ${kind.replace(/_/g, " ")} of ${what} was not sent: ${(err as Error)?.message ?? String(err)}`);
    };
  }
}

/** A hold line as the route takes it. */
function wireLine(line: DecisionHoldLine): DecisionLine {
  required(line?.feature, "lines[].feature");
  return {
    feature: line.feature,
    quantity: decimal(line.quantity)!,
    ...(line.estimated ? { estimated: true } : {}),
    ...(line.eventType ? { event_type: line.eventType } : {}),
    ...(line.properties ? { properties: line.properties } : {}),
  };
}

/**
 * `approval` as the route takes it: the summary, clamped, and the details'
 * digest. Details holding a number outside an IEEE 754 double are the
 * caller's to fix, a {@link CallerError}.
 */
async function wireApproval(approval: { summary?: string; details?: unknown }): Promise<NonNullable<DecisionRequest["approval"]>> {
  const summary = clampSummary(approval.summary);
  let digest: string | undefined;
  if (approval.details !== undefined) {
    try {
      digest = await approvalDigest(approval.details);
    } catch (err) {
      if (err instanceof NumberOutOfRangeError) throw new CallerError(CALLER_MESSAGES.detailsCanonical, { cause: err });
      throw err;
    }
  }
  return {
    ...(summary ? { summary } : {}),
    ...(digest !== undefined ? { details_digest: digest } : {}),
  };
}

/** The authorization half an `entitlement_unavailable` carries in its details. */
function authorizationFromDetails(details: ErrorDetail[]): DecisionAuthorization & { allowed: boolean } {
  const field = (name: string) => details.find((d) => d.field === `authorization.${name}`)?.message;
  const reason = field("reason");
  const refusedSide = field("refused_side");
  const approvalRequest = field("approval_request");
  return {
    allowed: field("allowed") === "true",
    reason: reason ?? null,
    refused_side: (refusedSide as DecisionAuthorization["refused_side"]) ?? null,
    approval_request: approvalRequest ? { id: approvalRequest } : null,
    retry_after: null,
  };
}
