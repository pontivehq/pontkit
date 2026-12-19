import { type OnUnavailableMemory, payerOf, wirePayer, type Payer } from "../transactions/availability";
import type { APIPromise, RequestOptions } from "./core";
import { PontiveAPIError } from "./errors";
import type {
  ActorLimitReached,
  CheckEntitlementRequest,
  CheckEntitlementResponse,
  ConsumeEntitlementRequest,
  ConsumeEntitlementResponse,
  GetEntitlementCustomerParams,
  GetEntitlementCustomerResponse,
  IngestResult,
  MeteredEntitlement,
  SchemaIssue,
  SentUsageEventInput,
} from "./generated/types";

/**
 * Usage and entitlement decisions attributed from a verified token
 * (pontive-spec 33, *SDK*; 53 §5.2, §8).
 *
 * `pontive.usage.track` batches usage events to the ingest host.
 * `pontive.usage.fromToken(principal)` and
 * `pontive.entitlements.fromToken(principal)` fill who used (`actor`,
 * `on_behalf_of`, `third_party_client_id`, `via`) from the principal the
 * resource-server middleware verified, and who pays: the `customerId` the
 * caller passes, else the token's organization's Customer. A check or a
 * consume names the organization as `subject`, which billing resolves inside
 * the call; usage sent to ingest names its Customer, looked up once and
 * cached.
 */

/** Who used, as attribution names it (pontive-spec 33, *Actor attribution*). */
export type UsageActorType = "user" | "agent" | "service_account" | "secret_key" | "external";

/** The actor of a usage event, a check or a consume. */
export interface UsageActor {
  type: UsageActorType;
  /** With its type's prefix (`user_`, `agt_`, `sa_`, `apikey_`), or for `external` the client's own id. */
  id: string;
  /** Only for an agent: its running copy, at most 128 characters from `[A-Za-z0-9._:-]`. */
  instance?: string;
}

/** An actor named without an instance: `onBehalfOf` (`user` or `external`) and `via` (`service_account`). */
export interface UsageActorRef {
  type: UsageActorType;
  id: string;
}

/**
 * Who used. Each field is optional: an event without `actor` is
 * unattributed. Ingest, check and consume check each field's form and drop a
 * broken one with an `invalid_actor` warning; attribution never refuses usage.
 */
export interface UsageAttribution {
  actor?: UsageActor;
  /** The person the actor acted for; only with an `agent`, `service_account` or `external` actor. */
  onBehalfOf?: UsageActorRef;
  /** The `app_` id of the third-party client a user's call came through; only with a `user` actor. */
  thirdPartyClientId?: string;
  /** The service account that relayed a user's call; only with a `user` actor. Attribution only, never a limit's target. */
  via?: UsageActorRef;
}

/** A usage property value: no nesting, no nulls. */
export type UsagePropertyValue = string | number | boolean;

/** A usage event for `fromToken(principal).track`: the Customer and attribution come from the token. */
export interface TokenUsageEvent {
  /** Unique per instance, 1 to 128 printable ASCII characters. Required: never generated at send time, so a retry repeats it. */
  transactionId: string;
  eventType: string;
  /** When the usage happened. Default: when `track` is called. */
  timestamp?: Date | string;
  properties?: Record<string, UsagePropertyValue>;
}

/** A usage event for `pontive.usage.track`, which names its Customer and, optionally, who used. */
export interface UsageEvent extends TokenUsageEvent, UsageAttribution {
  /** The `cus_` id of the Customer the event bills. */
  customerId: string;
}

/** What ingest did with a tracked event. A rejected event rejects `track` with {@link UsageEventRejectedError}. */
export interface UsageTrackResult {
  /** `duplicate`: the `transaction_id` was already stored with the same payload, so nothing was added. */
  status: "accepted" | "duplicate";
  /**
   * The stored event's `usage_` id, when ingest names it: always for a
   * duplicate, and for an accepted event only when it carries warnings.
   */
  id?: string;
  /** Schema warnings (`warn` validation), `reserved_property`, and `invalid_actor` for attribution dropped. */
  warnings: SchemaIssue[];
}

/** Why a check or consume was denied (pontive-spec 39, *Check, list, consume*). */
export type EntitlementDenialReason =
  | "not_entitled"
  | "allowance_exhausted"
  | "balance_exhausted"
  | "access_restricted"
  | "budget_reached"
  | "actor_limit_reached";

/**
 * A check's or consume's answer with its `limit` typed by its `reason`. On
 * `actor_limit_reached` it is the actor limit that refused, the first in the
 * order plan, manual, customer: `{ actor_limit_id, source, target, counts,
 * measure, allowance, used }`, `used` being the target's usage before the
 * request. Otherwise it is a metered feature's limit as read, or null for a
 * boolean or numeric feature.
 *
 * ```ts
 * const d = await pontive.entitlements.fromToken(principal).consume({ feature: "ai_credits", quantity: 12, transactionId: req.id });
 * if (d.reason === "actor_limit_reached") return agentOverLimit(d.limit); // d.limit: ActorLimitReached
 * ```
 */
export type EntitlementDecision<T extends { allowed: boolean; reason: string | null; limit: unknown }> =
  | (Omit<T, "allowed" | "reason" | "limit"> & {
      allowed: false;
      reason: "actor_limit_reached";
      limit: ActorLimitReached;
    })
  | (Omit<T, "reason" | "limit"> & {
      /** Set when `allowed` is false. */
      reason: Exclude<EntitlementDenialReason, "actor_limit_reached"> | null;
      limit: MeteredEntitlement | null;
    });

/** `entitlements.fromToken(principal).check`'s answer, its `limit` typed by its `reason`. */
export type EntitlementCheck = EntitlementDecision<CheckEntitlementResponse>;
/** `entitlements.fromToken(principal).consume`'s answer, its `limit` typed by its `reason`. */
export type EntitlementConsumption = EntitlementDecision<ConsumeEntitlementResponse>;

/** What {@link actorLimitReached} and {@link meteredLimit} read: any check's or consume's answer. */
export interface DecisionLimit {
  reason?: string | null;
  limit?: unknown;
}

/**
 * The actor limit that refused a check or consume, on `reason:
 * "actor_limit_reached"`; null for any other answer. It reads any decision:
 * `fromToken`'s, `pontive.billing.entitlements`' `check` and `consume`, and
 * the end user's `pontive.me.billing.checkEntitlement`.
 */
export function actorLimitReached(decision: DecisionLimit): ActorLimitReached | null {
  return decision.reason === "actor_limit_reached" && decision.limit ? (decision.limit as ActorLimitReached) : null;
}

/**
 * A metered feature's limit as a check or consume read it: allowance, used,
 * remaining and the period. Null for a boolean or numeric feature, and on an
 * actor limit's denial, whose `limit` is the actor limit
 * ({@link actorLimitReached}).
 */
export function meteredLimit(decision: DecisionLimit): MeteredEntitlement | null {
  return decision.reason !== "actor_limit_reached" && decision.limit ? (decision.limit as MeteredEntitlement) : null;
}

/** A check for `entitlements.fromToken(principal).check`. */
export interface TokenCheck {
  /** The feature's key or `feat_` id. */
  feature: string;
  /** A decimal; 1 when unset. */
  quantity?: number | string;
}

/** A consume for `entitlements.fromToken(principal).consume`. */
export interface TokenConsume extends TokenCheck {
  /** The recorded usage event's `transaction_id`: a retry with the same one never consumes twice. */
  transactionId: string;
  /** Required when the feature's meter has several event types. */
  eventType?: string;
  properties?: Record<string, UsagePropertyValue>;
}

/**
 * The fields of a verified principal that attribution and the paying Customer
 * are read from. Every `Principal` from `@pontive/server/resource-server` is
 * one: pass it as the middleware gave it, never a principal built from an
 * unverified token.
 */
export interface TokenPrincipal {
  /** `user_…`, `agt_…` or `sa_…`. */
  sub: string;
  /** The token's organization, whose Customer pays unless the caller names one. */
  orgId?: string;
  /** The running copy, when the subject itself is an agent. */
  agentInstance?: string;
  /** The `act` claim: an agent acting for the user, or a service account relaying the user's call. */
  actor?: { sub: string; agentInstance?: string };
  /** The `third_party_client` claim. */
  thirdPartyClient?: { id: string };
}

/** Options of `fromToken`. */
export interface FromTokenOptions {
  /**
   * The `cus_` id of the Customer that pays. When set it wins over the
   * token's organization, whatever the token carries; the attribution still
   * comes from the token. Needed for a token with no organization, such as
   * an agent's own outside any.
   */
  customerId?: string;
}

/**
 * `fromToken` found no Customer to bill: the token names no organization and
 * the caller passed no `customerId`, or the organization has no Customer.
 * Nothing was sent. Create the Customer first, or pass `customerId`; the SDK
 * never creates one.
 */
export class CustomerUnresolvedError extends Error {
  readonly code = "customer_unresolved";
  /** The token's organization, when it had one. */
  readonly orgId?: string;

  constructor(orgId?: string) {
    super(
      orgId
        ? `pontive: customer_unresolved: organization ${orgId} has no Customer; create it, or pass customerId`
        : "pontive: customer_unresolved: the token names no organization; pass customerId",
    );
    this.name = "CustomerUnresolvedError";
    if (orgId) this.orgId = orgId;
  }
}

/** Ingest rejected one tracked event (pontive-spec 33, *Error Handling*): the rest of its batch is unaffected. */
export class UsageEventRejectedError extends Error {
  /** The per-event code: `customer_not_found`, `timestamp_too_old`, `duplicate_mismatch`, `schema_mismatch`, … */
  readonly code: string;
  readonly transactionId: string;
  /** Why it did not fit its event type's schema, for `schema_mismatch`. */
  readonly violations: SchemaIssue[];
  readonly warnings: SchemaIssue[];

  constructor(transactionId: string, code: string, message: string, violations: SchemaIssue[], warnings: SchemaIssue[]) {
    super(`pontive: usage event ${transactionId} rejected: ${code}${message ? `: ${message}` : ""}`);
    this.name = "UsageEventRejectedError";
    this.code = code;
    this.transactionId = transactionId;
    this.violations = violations;
    this.warnings = warnings;
  }
}

const AGENT = "agt_";
const USER = "user_";
const SERVICE_ACCOUNT = "sa_";

/**
 * Who used, from a verified token, by pontive-spec 33's `fromToken` table:
 *
 * - a user's token: the user, with the third-party client it was issued to;
 * - an agent's own token: the agent, with its `agent_instance`;
 * - a service account's own token: the service account;
 * - a token delegated to an agent (`act.sub` an `agt_`): the agent, with
 *   `act.agent_instance`, on behalf of the user;
 * - a call a service account relayed (`act.sub` an `sa_`): the user, with the
 *   third-party client the exchange copied, via the service account (53 R7).
 *
 * A subject or actor the table does not know is unattributed. management-api
 * fills its own end-user check by the same table
 * (`core/billing/entitlement/attribution.go`, `FromToken`).
 */
export function attributionFromToken(principal: TokenPrincipal): UsageAttribution {
  const sub = principal.sub;
  if (!sub) return {};
  const client = principal.thirdPartyClient?.id ? { thirdPartyClientId: principal.thirdPartyClient.id } : {};

  const act = principal.actor;
  if (act) {
    if (act.sub.startsWith(AGENT)) {
      return {
        actor: { type: "agent", id: act.sub, ...(act.agentInstance ? { instance: act.agentInstance } : {}) },
        onBehalfOf: { type: "user", id: sub },
      };
    }
    if (act.sub.startsWith(SERVICE_ACCOUNT)) {
      return { actor: { type: "user", id: sub }, ...client, via: { type: "service_account", id: act.sub } };
    }
    return {};
  }

  if (sub.startsWith(USER)) return { actor: { type: "user", id: sub }, ...client };
  if (sub.startsWith(AGENT)) {
    return { actor: { type: "agent", id: sub, ...(principal.agentInstance ? { instance: principal.agentInstance } : {}) } };
  }
  if (sub.startsWith(SERVICE_ACCOUNT)) return { actor: { type: "service_account", id: sub } };
  return {};
}

/** The attribution as the API's JSON: only the fields set. @internal */
export function wireAttribution(a: UsageAttribution): Pick<SentUsageEventInput, "actor" | "on_behalf_of" | "third_party_client_id" | "via"> {
  return {
    ...(a.actor ? { actor: { ...a.actor } } : {}),
    ...(a.onBehalfOf ? { on_behalf_of: { ...a.onBehalfOf } } : {}),
    ...(a.thirdPartyClientId ? { third_party_client_id: a.thirdPartyClientId } : {}),
    ...(a.via ? { via: { ...a.via } } : {}),
  };
}

/** A quantity as the API's decimal string. @internal */
export function decimal(quantity: number | string | undefined): string | undefined {
  if (quantity === undefined) return undefined;
  if (typeof quantity === "string") return quantity;
  if (!Number.isFinite(quantity)) throw new TypeError(`pontive: quantity ${quantity} is not a finite number`);
  const s = String(quantity);
  // 1e-7 and 1e21 are not decimals the API reads.
  return /e/i.test(s) ? quantity.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 }) : s;
}

/** @internal */
export function required(value: unknown, field: string): void {
  if (typeof value !== "string" || value === "") throw new TypeError(`pontive: ${field} is required`);
}

/** A promise whose rejection nobody awaits is the caller's to handle, not an unhandled one of ours. */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** How long a lookup's answer is reused. */
const CUSTOMER_TTL_MS = 5 * 60_000;
/** How long "this organization has no Customer" is reused: a Customer may be created at any time. */
const NO_CUSTOMER_TTL_MS = 30_000;
const MAX_CACHED_CUSTOMERS = 10_000;

/**
 * Each organization's paying Customer, from `GET /v1/entitlements/customer`
 * (a key with the `decision` role), cached. Concurrent lookups for one
 * organization share one request.
 *
 * @internal
 */
export class CustomerCache {
  private readonly entries = new Map<string, { customerId: string | null; until: number }>();
  private readonly pending = new Map<string, Promise<string | null>>();

  constructor(
    private readonly lookup: (params: GetEntitlementCustomerParams) => APIPromise<GetEntitlementCustomerResponse>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The organization's Customer id, or `null` when it has none. */
  forOrganization(orgId: string): Promise<string | null> {
    const hit = this.entries.get(orgId);
    if (hit && hit.until > this.now()) return Promise.resolve(hit.customerId);
    let pending = this.pending.get(orgId);
    if (!pending) {
      pending = this.load(orgId).finally(() => this.pending.delete(orgId));
      this.pending.set(orgId, pending);
    }
    return pending;
  }

  private async load(orgId: string): Promise<string | null> {
    let customerId: string | null;
    try {
      customerId = (await this.lookup({ subject_type: "organization", subject_id: orgId })).customer_id || null;
    } catch (err) {
      if (!(err instanceof PontiveAPIError && err.code === "customer_not_found")) throw err;
      customerId = null;
    }
    this.entries.delete(orgId);
    if (this.entries.size >= MAX_CACHED_CUSTOMERS) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(orgId, { customerId, until: this.now() + (customerId ? CUSTOMER_TTL_MS : NO_CUSTOMER_TTL_MS) });
    return customerId;
  }
}

/** Ingest's limits on one request (pontive-spec 33, *Ingestion*). */
const MAX_BATCH_EVENTS = 500;
const MAX_BATCH_BYTES = 1 << 20;
const FLUSH_INTERVAL_MS = 1_000;

interface Queued {
  event: SentUsageEventInput;
  bytes: number;
  resolve: (result: UsageTrackResult) => void;
  reject: (err: unknown) => void;
}

const encoder = new TextEncoder();

/**
 * Batches usage events: a batch is sent at 500 events, at ingest's 1 MiB body,
 * or a second after its first event, whichever comes first. A batch is retried
 * as any call is (a 429, a 5xx or a network failure, honouring `Retry-After`),
 * with the same body, so the same `transaction_id`s.
 *
 * @internal
 */
export class UsageBatcher {
  private queue: Queued[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inflight = new Set<Promise<void>>();
  private readonly preparing = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    private readonly send: (events: SentUsageEventInput[]) => PromiseLike<IngestResult>,
    private readonly limits = { events: MAX_BATCH_EVENTS, bytes: MAX_BATCH_BYTES, intervalMs: FLUSH_INTERVAL_MS },
  ) {}

  /** Throws once `close` was called: an event tracked after it would never be sent. */
  assertOpen(): void {
    if (this.closed) throw new Error("pontive: usage is closed; track before close()");
  }

  /** Queues one event; resolves when ingest has answered for it. */
  enqueue(event: SentUsageEventInput): Promise<UsageTrackResult> {
    const bytes = encoder.encode(JSON.stringify(event)).length;
    return new Promise<UsageTrackResult>((resolve, reject) => {
      // The body is "[" + the events joined by "," + "]".
      if (this.queue.length > 0 && 2 + this.bytes + this.queue.length + bytes > this.limits.bytes) this.sendQueued();
      this.queue.push({ event, bytes, resolve, reject });
      this.bytes += bytes;
      if (this.queue.length >= this.limits.events) this.sendQueued();
      else this.timer ??= setTimeout(() => this.sendQueued(), this.limits.intervalMs);
    });
  }

  /** Holds `flush` until `step` settles: an event still finding its Customer. */
  hold(step: Promise<unknown>): void {
    this.preparing.add(step);
    const done = () => this.preparing.delete(step);
    step.then(done, done);
  }

  /** Sends every queued event now and waits until each batch in flight is answered. Never rejects. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.preparing]);
    this.sendQueued();
    await Promise.allSettled([...this.inflight]);
  }

  /** Refuses further events, then flushes, those still finding their Customer included. */
  close(): Promise<void> {
    this.closed = true;
    return this.flush();
  }

  private sendQueued(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.bytes = 0;
    const delivery = this.deliver(batch);
    this.inflight.add(delivery);
    void delivery.finally(() => this.inflight.delete(delivery));
  }

  private async deliver(batch: Queued[]): Promise<void> {
    let result: IngestResult;
    try {
      result = await this.send(batch.map((q) => q.event));
    } catch (err) {
      for (const q of batch) q.reject(err);
      return;
    }
    const listed = new Map((result?.results ?? []).map((r) => [r.index, r]));
    batch.forEach((q, index) => {
      const r = listed.get(index);
      const warnings = r?.warnings ?? [];
      if (!r || r.status === "accepted" || r.status === "duplicate") {
        q.resolve({ status: r?.status === "duplicate" ? "duplicate" : "accepted", ...(r?.id ? { id: r.id } : {}), warnings });
      } else {
        const { transaction_id: transactionId = "" } = q.event;
        q.reject(new UsageEventRejectedError(transactionId, r.code || r.status, r.message ?? "", r.violations ?? [], warnings));
      }
    });
  }
}

/** What both `fromToken` handles share: the token's attribution and who pays. */
export abstract class FromToken {
  /** Who used, from the token (pontive-spec 33's table). Spread it into a `pontive.usage.track` event to send it yourself. */
  readonly attribution: UsageAttribution;

  /** @internal */
  constructor(
    protected readonly principal: TokenPrincipal,
    protected readonly options: FromTokenOptions,
    protected readonly customers: CustomerCache,
  ) {
    this.attribution = attributionFromToken(principal);
  }

  /**
   * The `cus_` id of the Customer that pays: the `customerId` passed, else the
   * token's organization's. Rejects with {@link CustomerUnresolvedError} when
   * there is none.
   */
  async customerId(): Promise<string> {
    if (this.options.customerId) return this.options.customerId;
    const orgId = this.principal.orgId;
    if (!orgId) throw new CustomerUnresolvedError();
    const customerId = await this.customers.forOrganization(orgId);
    if (!customerId) throw new CustomerUnresolvedError(orgId);
    return customerId;
  }
}

/** `pontive.usage.fromToken(principal)`: usage attributed from a verified token. */
export class UsageFromToken extends FromToken {
  /** @internal */
  constructor(
    principal: TokenPrincipal,
    options: FromTokenOptions,
    customers: CustomerCache,
    private readonly batcher: UsageBatcher,
  ) {
    super(principal, options, customers);
  }

  /**
   * Sends one usage event, batched, for the token's Customer and attributed
   * to the token. Resolves when ingest has accepted it; rejects with
   * {@link CustomerUnresolvedError} (nothing sent), with
   * {@link UsageEventRejectedError} (such as `customer_not_found`), or with
   * the batch's `PontiveAPIError` or `PontiveConnectionError` once its retries
   * are spent. Not awaiting it is safe: a rejection nobody awaits is not an
   * unhandled one.
   */
  track(event: TokenUsageEvent): Promise<UsageTrackResult> {
    let wire: Omit<SentUsageEventInput, "customer_id">;
    try {
      this.batcher.assertOpen();
      wire = usageEvent(event, this.attribution);
    } catch (err) {
      return handled(Promise.reject(err));
    }
    const customer = this.customerId();
    this.batcher.hold(customer);
    return handled(customer.then((customerId) => this.batcher.enqueue({ ...wire, customer_id: customerId })));
  }
}

/** The decision routes `fromToken` calls: `pontive.billing.entitlements`'s. @internal */
export interface EntitlementsApi {
  check: (body: CheckEntitlementRequest, options?: RequestOptions) => APIPromise<CheckEntitlementResponse>;
  consume: (body: ConsumeEntitlementRequest, options?: RequestOptions) => APIPromise<ConsumeEntitlementResponse>;
}

/** `pontive.entitlements.fromToken(principal)`: decisions attributed from a verified token. */
export class EntitlementsFromToken extends FromToken {
  /** @internal */
  constructor(
    principal: TokenPrincipal,
    options: FromTokenOptions,
    customers: CustomerCache,
    private readonly api: EntitlementsApi,
    private readonly memory?: OnUnavailableMemory,
  ) {
    super(principal, options, customers);
  }

  /**
   * Whether the token's Customer may use `quantity` of `feature`, the token's
   * actor included (`POST /v1/entitlements/check`). No side effects. A denial
   * is `allowed: false` with a `reason`, never an error; on
   * `actor_limit_reached` its `limit` is the actor limit that refused.
   * `warnings` lists attribution dropped (`invalid_actor`). Asked by
   * `subject`, the token's organization, so billing finds its Customer in
   * the same call, or by the `customerId` passed. Rejects with
   * {@link CustomerUnresolvedError} when no Customer pays.
   */
  async check(input: TokenCheck, options?: RequestOptions): Promise<EntitlementCheck> {
    required(input?.feature, "feature");
    const quantity = decimal(input.quantity);
    const payer = this.payer();
    const decision = await this.paid(payer, () =>
      this.api.check(
        {
          ...wirePayer(payer),
          feature: input.feature,
          ...(quantity !== undefined ? { quantity } : {}),
          ...wireAttribution(this.attribution),
        },
        options,
      ),
    );
    this.memory?.rememberAnswer(payer, input.feature, decision);
    return decision as EntitlementCheck;
  }

  /**
   * Decides as `check` does and, when allowed, records the usage event,
   * attributed to the token (`POST /v1/entitlements/consume`). Sent by
   * `subject`, the token's organization, which billing resolves to its
   * Customer inside the consume, so no Customer lookup comes first
   * (pontive-spec 56 §5.7); or by the `customerId` passed. A retry with the
   * same `transactionId` answers the first decision (`replayed`) and never
   * consumes twice. A `429 consume_busy` is retried after its `Retry-After`;
   * one left after the retries rejects with `ConsumeBusyError`. Rejects with
   * {@link CustomerUnresolvedError} when no Customer pays.
   */
  async consume(input: TokenConsume, options?: RequestOptions): Promise<EntitlementConsumption> {
    required(input?.feature, "feature");
    required(input.transactionId, "transactionId");
    const quantity = decimal(input.quantity);
    const payer = this.payer();
    const decision = await this.paid(payer, () =>
      this.api.consume(
        {
          ...wirePayer(payer),
          feature: input.feature,
          transaction_id: input.transactionId,
          ...(quantity !== undefined ? { quantity } : {}),
          ...(input.eventType ? { event_type: input.eventType } : {}),
          ...(input.properties ? { properties: input.properties } : {}),
          ...wireAttribution(this.attribution),
        },
        options,
      ),
    );
    this.memory?.rememberAnswer(payer, input.feature, decision);
    return decision as EntitlementConsumption;
  }

  /** Who pays: the `customerId` passed, else the token's organization; neither is `customer_unresolved`. */
  private payer(): Payer {
    const payer = payerOf(this.options.customerId, this.principal.orgId);
    if (!payer) throw new CustomerUnresolvedError();
    return payer;
  }

  /** An organization billing finds no Customer for is `customer_unresolved`, as the lookup answered it. */
  private async paid<T>(payer: Payer, send: () => PromiseLike<T>): Promise<T> {
    try {
      return await send();
    } catch (err) {
      if ("organizationId" in payer && err instanceof PontiveAPIError && err.code === "customer_not_found") {
        throw new CustomerUnresolvedError(payer.organizationId);
      }
      throw err;
    }
  }
}

/** An event as the API's JSON, without its Customer. */
function usageEvent(event: TokenUsageEvent, attribution: UsageAttribution): Omit<SentUsageEventInput, "customer_id"> {
  required(event?.transactionId, "transactionId");
  required(event.eventType, "eventType");
  const timestamp = event.timestamp instanceof Date ? event.timestamp.toISOString() : (event.timestamp ?? new Date().toISOString());
  return {
    transaction_id: event.transactionId,
    event_type: event.eventType,
    timestamp,
    ...wireAttribution(attribution),
    ...(event.properties ? { properties: event.properties } : {}),
  };
}

/**
 * `pontive.usage`: usage events, batched (pontive-spec 33, *SDK*).
 *
 * ```ts
 * // A key with usage_ingest: the Customer named
 * pontive.usage.track({ transactionId: req.id, customerId: "cus_…", eventType: "llm_completion", properties: { model } });
 *
 * // A key with the decision role: the Customer and who used, from the verified token
 * await pontive.usage.fromToken(principal).track({ transactionId: req.id, eventType: "llm_completion", properties: { model } });
 *
 * await pontive.usage.close(); // as the process shuts down
 * ```
 */
export class Usage {
  /** @internal */
  constructor(
    private readonly batcher: UsageBatcher,
    private readonly customers: CustomerCache,
  ) {}

  /**
   * Sends one usage event for the Customer it names, batched: up to 500
   * events or a second, retried on a 429 or a 5xx with the same
   * `transaction_id`s. Resolves when ingest has accepted it; rejects with
   * {@link UsageEventRejectedError} (such as `customer_not_found`), or with
   * the batch's error once its retries are spent. Not awaiting it is safe.
   */
  track(event: UsageEvent): Promise<UsageTrackResult> {
    try {
      this.batcher.assertOpen();
      required(event?.customerId, "customerId");
      const { customerId, actor, onBehalfOf, thirdPartyClientId, via } = event;
      const wire = usageEvent(event, { actor, onBehalfOf, thirdPartyClientId, via });
      return handled(this.batcher.enqueue({ ...wire, customer_id: customerId }));
    } catch (err) {
      return handled(Promise.reject(err));
    }
  }

  /**
   * Usage attributed from the principal the resource-server middleware
   * verified: who used by pontive-spec 33's table, and who pays, the
   * `customerId` passed, else the token's organization's Customer (looked up
   * with `GET /v1/entitlements/customer` and cached). Its key needs the
   * `decision` role.
   */
  fromToken(principal: TokenPrincipal, options: FromTokenOptions = {}): UsageFromToken {
    return new UsageFromToken(principal, options, this.customers, this.batcher);
  }

  /**
   * Sends every queued event now and waits for ingest's answers; never
   * rejects. Await it before a serverless handler returns, whose process may
   * be frozen with events still queued.
   */
  flush(): Promise<void> {
    return this.batcher.flush();
  }

  /** Flushes, then refuses further events. Call it as the process shuts down, on `SIGTERM` say. */
  close(): Promise<void> {
    return this.batcher.close();
  }
}

/**
 * `pontive.entitlements`: decisions attributed from a verified token
 * (pontive-spec 39, *Check, list, consume*; 53 §8). Checks and consumes by
 * Customer alone are `pontive.billing.entitlements`.
 *
 * ```ts
 * const r = await pontive.entitlements.fromToken(principal).consume({ feature: "ai_credits", quantity: 12, transactionId: req.id });
 * if (r.reason === "actor_limit_reached") return agentOverLimit(r.limit); // the actor limit that refused
 * if (!r.allowed) return new Response(r.reason, { status: 402 });
 * ```
 */
export class Entitlements {
  /** @internal */
  constructor(
    private readonly customers: CustomerCache,
    private readonly api: EntitlementsApi,
    private readonly memory?: OnUnavailableMemory,
  ) {}

  /**
   * Checks and consumes attributed from the principal the resource-server
   * middleware verified, paid by the `customerId` passed, else by the
   * token's organization's Customer, which billing finds inside the call.
   * Each answer's `on_unavailable` is remembered for `pontive.transactions`.
   * Its key needs the `decision` role.
   */
  fromToken(principal: TokenPrincipal, options: FromTokenOptions = {}): EntitlementsFromToken {
    return new EntitlementsFromToken(principal, options, this.customers, this.api, this.memory);
  }
}
