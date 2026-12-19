import { wirePayer, type OnUnavailableMemory, type Payer } from "../transactions/availability";
import type { BackgroundQueue } from "../transactions/background";
import { HoldSettler, type ConsumeApi, type HoldsApi } from "../transactions/holds";
import { backoff } from "../management/core";
import { ConsumeBusyError, PontiveAPIError, PontiveConnectionError } from "../management/errors";
import type { CreateHoldRequest, CreateHoldResponse, HoldLineInput, SettleLineInput } from "../management/generated/types";
import { CustomerUnresolvedError, decimal, wireAttribution, type UsageAttribution, type UsagePropertyValue } from "../management/usage";
import { MeteredCallRefusedError, UnmeteredCallError } from "./errors";
import {
  checkedKeyPrefix,
  DEFAULTS,
  EVENT_TYPE,
  joinKey,
  resolveFeatures,
  type AIBackgroundCall,
  type AIFeatures,
  type MeteredFetchOptions,
} from "./options";
import { SSEParser } from "./sse";
import { countOf, readRequest, reportedByBody, StreamUsage, wireFormatOf, type ReadRequest, type Reported, type TokenUsage } from "./wire";

/**
 * The metered client's engine (pontive-spec 57 §7.3, §7.4): a `fetch` that
 * holds before an LLM call, calls the provider, and settles or releases the
 * hold off the response path. One engine per `Pontive` client; a `fetch` per
 * binding, which is per incoming request.
 *
 * The binding rules it keeps (57 §7.3):
 * - the hold is the only call it makes, and waits for, before the provider's;
 *   the count endpoint is added only near a limit, after a refusal for an
 *   amount, or with `countTokens: "always"`;
 * - nothing is awaited after the provider answers: the settle or release is
 *   queued, and a stream is handed back as it arrives.
 *
 * @internal
 */

/** The `fetch` the metered client hands a provider SDK. */
export type MeteredFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Who pays for the calls of one binding, and who made them. @internal */
export interface Binding {
  /** The payer; throws {@link CustomerUnresolvedError} when there is none. */
  payer(): Payer;
  attribution: UsageAttribution;
}

/** @internal */
export interface AIDeps {
  holds: HoldsApi;
  /** `pontive.billing.entitlements.consume`: the late write's record-only consume. */
  consume: ConsumeApi;
  memory: OnUnavailableMemory;
  queue: BackgroundQueue;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  warn?: (message: string) => void;
  /** How long a `consume_busy` hold is asked again, in milliseconds. Default 10 seconds. */
  holdDeadline?: number;
  /** A new transaction id. Default: `llm_` and a random UUID. */
  newId?: () => string;
}

/** Reasons a hold is refused for an amount: a count may turn them around (57 §7.4, step 2). */
const FOR_AN_AMOUNT = new Set(["allowance_exhausted", "balance_exhausted", "actor_limit_reached"]);
/** How long a failed attempt is remembered for its SDK's retry. */
const RETRY_WINDOW_MS = 60_000;
/** The most attempts a fetch remembers. */
const MAX_REMEMBERED = 256;
/** How long usage owed after a billing outage is retried. */
const OWED_RETRY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HOLD_TTL_S = 600;
const DEFAULT_HOLD_DEADLINE_MS = 10_000;
/** `{transaction_id}:{n}` must fit billing's 128 characters. */
const TRANSACTION_ID = /^[\x21-\x7e]{1,120}$/;

/**
 * The property that marks one usage event per call, which the starter
 * template's `llm_calls` meter counts (pontive-spec 57 §7.4): hold line 1
 * carries it, and the settle puts it on its line of line 1's feature, else
 * on its first line above zero.
 */
const CALL = "call";

/** A token type the client holds and settles a line for, in the hold's order. */
type Role = "input" | "cachedInput" | "cacheWrite" | "output" | "requests";
const ROLES: Role[] = ["input", "cachedInput", "cacheWrite", "output", "requests"];

/** The engine one `Pontive` client shares between its bindings. @internal */
export class Engine {
  readonly settler: HoldSettler;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly warn: (message: string) => void;
  readonly holdDeadline: number;
  readonly newId: () => string;
  /** Count endpoints that answered 404 or 405, by URL: never asked again in this process (57 §7.4). */
  readonly noCount = new Set<string>();
  private readonly warned = new Set<string>();
  /** Answers being read in the background before their settle is queued. */
  private readonly reading = new Set<Promise<void>>();

  constructor(readonly deps: AIDeps) {
    this.settler = new HoldSettler(deps.holds, deps.queue, deps.memory, deps.consume);
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.warn = deps.warn ?? ((message) => console.warn(message));
    this.holdDeadline = deps.holdDeadline ?? DEFAULT_HOLD_DEADLINE_MS;
    this.newId = deps.newId ?? (() => `llm_${crypto.randomUUID()}`);
  }

  /** Warns once per process for each `key`. */
  warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warn(message);
  }

  /** Keeps an answer being read until its settle is queued, so `flush` waits for it. */
  track(reading: Promise<void>): void {
    this.reading.add(reading);
    void reading.finally(() => this.reading.delete(reading));
  }

  /** Waits for the answers being read and every settle and release queued. Never rejects. */
  async flush(): Promise<void> {
    while (this.reading.size) await Promise.allSettled([...this.reading]);
    await this.deps.queue.flush();
  }

  /** Refuses further background work, once the answers being read are queued, then flushes. */
  async close(): Promise<void> {
    while (this.reading.size) await Promise.allSettled([...this.reading]);
    await this.deps.queue.close();
  }

  /** A metered `fetch` for one binding. */
  fetch(binding: Binding, options: MeteredFetchOptions): MeteredFetch {
    return new MeteredCalls(this, binding, options).fetch;
  }
}

/** A failed attempt, kept for its SDK's retry: the retry keeps the attempt's transaction id once its hold is freed. */
interface Failed {
  /** The call's transaction id. */
  callId: string;
  /** The failed attempt's: the call's, or `{callId}-r{n}`. */
  lastId: string;
  at: number;
  /** The attempt's release landed or was given up: a new hold under its id is decided afresh. */
  freed: boolean;
  retries: number;
}

/** An answer retrying cannot change, kept so the SDK's retries of the call get it at once. */
interface Final {
  error: unknown;
  at: number;
}

/** The provider call's request, as the fetch received it. */
interface Outgoing {
  input: RequestInfo | URL;
  init: RequestInit | undefined;
  url: URL;
  headers: Headers;
  signal: AbortSignal | undefined;
}

/** Where an attempt's usage goes: the hold it made, or, after a billing outage, a write once billing answers. */
type Sink = { kind: "hold"; holdId: string; until: number } | { kind: "late"; request: CreateHoldRequest } | { kind: "none" };

/** One binding's calls: its `fetch`, the calls it numbered, the attempts it remembers. */
class MeteredCalls {
  private readonly features: AIFeatures;
  /** Every line's event type: `llm_call`, under the catalog's key prefix. */
  private readonly eventType: string;
  private readonly o: Required<
    Pick<MeteredFetchOptions, "defaultMaxOutputTokens" | "countTokens" | "countMargin" | "estimateDivisor" | "estimatePartTokens">
  > &
    MeteredFetchOptions;
  private sequence = 0;
  private readonly failed = new Map<string, Failed>();
  private readonly finals = new Map<string, Final>();

  constructor(
    private readonly engine: Engine,
    private readonly binding: Binding,
    options: MeteredFetchOptions,
  ) {
    this.features = resolveFeatures(options ?? {});
    this.eventType = joinKey(checkedKeyPrefix(options?.keyPrefix), EVENT_TYPE);
    const defined = Object.fromEntries(Object.entries(options ?? {}).filter(([, v]) => v !== undefined));
    this.o = { ...DEFAULTS, ...defined } as MeteredCalls["o"];
    if (!(this.o.countMargin >= 0) || !Number.isFinite(this.o.countMargin))
      throw new TypeError("pontive: countMargin must be zero or above");
    if (!(this.o.estimateDivisor > 0)) throw new TypeError("pontive: estimateDivisor must be above zero");
    if (!["near_limit", "always", "never"].includes(this.o.countTokens))
      throw new TypeError(`pontive: unknown countTokens ${this.o.countTokens}`);
    if (typeof this.o.transactionId === "string" && !TRANSACTION_ID.test(this.o.transactionId)) {
      throw new TypeError("pontive: transactionId must be 1 to 120 printable ASCII characters");
    }
  }

  /** The provider's `fetch`: the one given, or the global one, looked up at each call. */
  private providerFetch(): typeof fetch {
    return this.o.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** The `fetch` handed to the provider SDK. */
  readonly fetch: MeteredFetch = async (input, init) => {
    const base = this.providerFetch();
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = new URL(input instanceof Request ? input.url : String(input));
    const format = wireFormatOf(method, url);
    if (!format) return base(input, init);

    const text = await bodyText(input, init);
    const unmetered = (why: string): Promise<Response> => {
      if (this.o.strict) throw new UnmeteredCallError(why, url.toString());
      this.engine.warnOnce(`unmetered:${why}`, `[pontive] an LLM call to ${url.origin}${url.pathname} was sent unmetered: ${why}`);
      return base(input, init);
    };
    if (typeof text !== "string") return unmetered(text === null ? "the request has no body" : "the request body is not readable");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return unmetered("the request body is not JSON");
    }
    const read = readRequest(format, url, parsed, {
      divisor: this.o.estimateDivisor,
      partTokens: this.o.estimatePartTokens,
      defaultMaxOutputTokens: this.o.defaultMaxOutputTokens,
    });
    if ("unreadable" in read) return unmetered(read.unreadable);

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const out: Outgoing = {
      input,
      init,
      url,
      headers,
      signal: init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined,
    };
    return this.call(out, read, parsed as Record<string, unknown>, `${method} ${url} ${text.length}:${hash(text)}`);
  };

  /** One attempt of a metered call. */
  private async call(out: Outgoing, read: ReadRequest, body: Record<string, unknown>, fingerprint: string): Promise<Response> {
    const now = this.engine.now();
    this.prune(now);
    // The SDK's retry of a call refused, or failed for good, before the provider: the same answer, billing not asked again.
    const sdkRetry = Number(out.headers.get("x-stainless-retry-count") ?? 0) > 0;
    const final = sdkRetry ? this.finals.get(fingerprint) : undefined;
    if (final) throw final.error;

    try {
      return await this.attempt(out, read, body, fingerprint);
    } catch (err) {
      if (isFinal(err)) this.finals.set(fingerprint, { error: err, at: this.engine.now() });
      throw err;
    }
  }

  private async attempt(out: Outgoing, read: ReadRequest, body: Record<string, unknown>, fingerprint: string): Promise<Response> {
    const payer = this.binding.payer();
    const transactionId = this.transactionId(out, body, fingerprint);
    const props = this.properties(read);
    const ttlMs = (this.o.holdTtl ?? DEFAULT_HOLD_TTL_S) * 1000;
    const report = this.reporter(transactionId);

    let input = read.inputEstimate;
    let estimated = read.estimated;
    const countable = (): boolean =>
      estimated && this.o.countTokens !== "never" && !!read.count && !this.engine.noCount.has(countKey(read.count.url));

    if (this.o.countTokens === "always" && countable()) {
      const counted = await this.count(read, out);
      if (counted !== undefined) {
        input = counted;
        estimated = false;
      }
    }

    const request = (lines: HoldLineInput[]): CreateHoldRequest => ({
      ...wirePayer(payer),
      transaction_id: transactionId,
      lines,
      ...(this.o.holdTtl !== undefined ? { ttl: this.o.holdTtl } : {}),
      estimate_margin: decimal(this.o.countMargin),
      ...wireAttribution(this.binding.attribution),
    });
    const first = request(this.holdLines(read, input, estimated, props));

    let answer: CreateHoldResponse;
    try {
      answer = await this.hold(payer, first);
    } catch (err) {
      // Billing did not answer: each feature's on_unavailable decides (pontive-spec 56 §5.8, U2).
      if (!unavailable(err)) throw err;
      if (!this.engine.deps.memory.allows(payer, featuresOf(first))) {
        this.lostAnswer(fingerprint, payer, transactionId, report);
        throw err;
      }
      return this.provider(out, read, fingerprint, transactionId, input, estimated, { kind: "late", request: first }, payer, report);
    }

    // Count, then hold again: near the limit, or refused for an amount (57 §7.4, step 2).
    const nearOrShort = answer.allowed ? answer.near_limit : FOR_AN_AMOUNT.has(answer.reason ?? "");
    if (nearOrShort && countable()) {
      const counted = await this.count(read, out);
      if (counted !== undefined) {
        const exact = request(this.holdLines(read, counted, false, props));
        if (answer.allowed) {
          // A re-hold in place: the estimate is replaced by the count. Refused, the first hold stands, and is released.
          let again: CreateHoldResponse | undefined;
          try {
            again = await this.hold(payer, exact);
          } catch {
            // Billing stopped answering between the two: the estimated hold stands.
          }
          if (again && !again.allowed) {
            const held = answer.hold?.hold_id;
            if (held)
              void this.engine.settler.release(held, { until: this.engine.now() + ttlMs, onError: (e) => report(e, "release", held) });
            throw new MeteredCallRefusedError(again, transactionId);
          }
          if (again) answer = again;
          input = counted;
          estimated = false;
        } else if (counted < input) {
          // A count at or above the refused estimate would be refused again, and is not asked (57 §7.4).
          try {
            answer = await this.hold(payer, exact);
          } catch (err) {
            if (unavailable(err)) this.lostAnswer(fingerprint, payer, transactionId, report);
            throw new MeteredCallRefusedError(answer, transactionId);
          }
          input = counted;
          estimated = false;
        }
      }
    }

    if (!answer.allowed) throw new MeteredCallRefusedError(answer, transactionId);

    const holdId = answer.hold?.hold_id;
    if (!holdId || answer.hold?.status !== "held") {
      // A replay of a transaction already settled or expired: it was paid for, and is not paid again.
      this.engine.warnOnce(
        `closed:${transactionId}`,
        `[pontive] transaction ${transactionId} was already ${answer.hold?.status ?? "closed"}; the call is sent and not paid again`,
      );
      return this.provider(out, read, fingerprint, transactionId, input, estimated, { kind: "none" }, payer, report);
    }
    const expires = answer.hold?.expires_at ? Date.parse(answer.hold.expires_at) : NaN;
    const until = Number.isFinite(expires) ? expires : this.engine.now() + ttlMs;
    return this.provider(out, read, fingerprint, transactionId, input, estimated, { kind: "hold", holdId, until }, payer, report);
  }

  /** Calls the provider; a failure releases, a success settles, both in the background. */
  private async provider(
    out: Outgoing,
    read: ReadRequest,
    fingerprint: string,
    transactionId: string,
    input: number,
    estimated: boolean,
    sink: Sink,
    payer: Payer,
    report: Reporter,
  ): Promise<Response> {
    const base = this.providerFetch();
    let response: Response;
    try {
      response = await send(base, out, read.rewritten);
    } catch (err) {
      this.failedAttempt(fingerprint, transactionId, this.release(sink, payer, transactionId, report));
      throw err;
    }
    if (!response.ok) {
      // The provider charges only for what it answered: a non-2xx frees the hold, and the SDK's retry holds again.
      this.failedAttempt(fingerprint, transactionId, this.release(sink, payer, transactionId, report));
      return response;
    }
    this.failed.delete(fingerprint);
    if (sink.kind === "none") return response;

    const settle = (usage: TokenUsage, estimatedRoles: ReadonlySet<Role>, reported: Reported): void => {
      const lines = this.settleLines(read, usage, estimatedRoles, reported, response);
      if (sink.kind === "hold") {
        if (lines.length === 0)
          void this.engine.settler.release(sink.holdId, { until: sink.until, onError: (e) => report(e, "release", sink.holdId) });
        else void this.engine.settler.settle(sink.holdId, lines, { until: sink.until, onError: (e) => report(e, "settle", sink.holdId) });
      } else if (lines.length === 0) {
        void this.release(sink, payer, transactionId, report);
      } else {
        void this.writeLate(payer, sink.request, lines, report);
      }
    };
    const whole = (u: Partial<TokenUsage> | undefined): TokenUsage => ({
      input: u?.input ?? 0,
      cachedInput: u?.cachedInput ?? 0,
      cacheWrite: u?.cacheWrite ?? 0,
      output: u?.output ?? 0,
    });
    /** The held amounts, for an answer that reported no usage: the input as held and the most output. */
    const asHeld = (output: number): [TokenUsage, Set<Role>] => [
      { input, cachedInput: 0, cacheWrite: 0, output },
      new Set<Role>(estimated ? ["input", "output"] : ["output"]),
    ];

    const type = response.headers.get("content-type") ?? "";
    if (read.stream && response.body && type.includes("text/event-stream")) {
      return observeStream(response, read, (usage) => {
        if (usage.final) {
          settle(whole(usage.reported.usage), new Set(), usage.reported);
          return;
        }
        // An aborted stream settles the last usage reported; what it never reported is estimated (57 §7.4, step 5).
        const u = usage.reported.usage ?? {};
        const roles = new Set<Role>();
        const reportedInput = u.input !== undefined;
        if (!reportedInput && estimated) roles.add("input");
        const output = Math.max(u.output ?? 0, usage.deltas);
        if (usage.deltas > (u.output ?? 0)) roles.add("output");
        settle(
          reportedInput
            ? { input: u.input!, cachedInput: u.cachedInput ?? 0, cacheWrite: u.cacheWrite ?? 0, output }
            : { input, cachedInput: 0, cacheWrite: 0, output },
          roles,
          usage.reported,
        );
      });
    }

    // Not streamed: a copy is read in the background, and the response handed back untouched.
    const copy = response.clone();
    this.engine.track(
      (async () => {
        let parsed: unknown;
        try {
          parsed = await copy.json();
        } catch {
          // Not JSON: nothing reported.
        }
        const reported = reportedByBody(read.format, parsed);
        if (reported.usage) settle(whole(reported.usage), new Set(), reported);
        else settle(...asHeld(read.maxOutput), reported);
      })(),
    );
    return response;
  }

  /** The hold, asked again on `consume_busy` until the deadline; the answer's on_unavailable is remembered. */
  private async hold(payer: Payer, body: CreateHoldRequest): Promise<CreateHoldResponse> {
    const until = this.engine.now() + this.engine.holdDeadline;
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.engine.deps.holds.create(body, { maxRetries: 0 });
        this.engine.deps.memory.rememberAnswer(payer, undefined, answer);
        return answer;
      } catch (err) {
        if ("organizationId" in payer && err instanceof PontiveAPIError && err.code === "customer_not_found") {
          throw new CustomerUnresolvedError(payer.organizationId);
        }
        if (!(err instanceof ConsumeBusyError)) throw err;
        const wait = backoff(attempt, err.headers);
        if (this.engine.now() + wait > until) throw err;
        await this.engine.sleep(wait);
      }
    }
  }

  /** The provider's count of the input, or undefined: none for this request, the endpoint absent, or it failed. */
  private async count(read: ReadRequest, out: Outgoing): Promise<number | undefined> {
    const count = read.count;
    if (!count) return undefined;
    const base = this.providerFetch();
    const headers = new Headers(out.headers);
    for (const name of ["content-length", "idempotency-key", "x-stainless-retry-count"]) headers.delete(name);
    headers.set("content-type", "application/json");
    headers.set("accept", "application/json");
    try {
      const res = await base(count.url, { method: "POST", headers, body: count.body, ...(out.signal ? { signal: out.signal } : {}) });
      if (res.status === 404 || res.status === 405) {
        this.engine.noCount.add(countKey(count.url));
        await res.body?.cancel().catch(() => {});
        return undefined;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return undefined;
      }
      const n = countOf(await res.json());
      return n === undefined ? undefined : Math.max(1, Math.ceil(n));
    } catch (err) {
      // The caller gave up: so does the call. Any other failure leaves the estimate.
      if (out.signal?.aborted) throw err;
      return undefined;
    }
  }

  /** The hold's lines: one per token type with a feature, input at the estimate or count, output at the most the call can produce. */
  private holdLines(read: ReadRequest, input: number, estimated: boolean, props: Record<string, UsagePropertyValue>): HoldLineInput[] {
    const lines: HoldLineInput[] = [];
    const f = this.features;
    const line = (feature: string, quantity: number, isEstimate: boolean): HoldLineInput => ({
      feature,
      quantity: decimal(quantity)!,
      ...(isEstimate ? { estimated: true } : {}),
      event_type: this.eventType,
      properties: props,
    });
    for (const role of this.heldRoles(read)) {
      const feature = f[role]!;
      switch (role) {
        case "input":
          lines.push(line(feature, input, estimated));
          break;
        // Settled only on a line the hold has: held at one token, the actual recorded at settle as reported.
        case "cachedInput":
        case "cacheWrite":
          lines.push(line(feature, 1, true));
          break;
        case "output":
          lines.push(line(feature, read.maxOutput, false));
          break;
        case "requests":
          lines.push(line(feature, 1, false));
          break;
      }
    }
    // The call's marker, which billing's llm_calls meter counts: on line 1, always above zero, so an expiry records it once.
    if (lines.length) lines[0] = { ...lines[0], properties: { ...props, [CALL]: true } };
    return lines;
  }

  /** The token types the hold has a line for, in its order: those with a feature, and output only when the call can produce any. */
  private heldRoles(read: ReadRequest): Role[] {
    return ROLES.filter((role) => this.features[role] && (role !== "output" || read.maxOutput > 0));
  }

  /** The settle's lines, in the hold's order: one per held token type whose quantity is above zero. */
  private settleLines(
    read: ReadRequest,
    usage: TokenUsage,
    estimated: ReadonlySet<Role>,
    reported: Reported,
    response: Response,
  ): SettleLineInput[] {
    const f = this.features;
    const quantity: Record<Role, number> = {
      // A token type without a feature of its own is billed as input.
      input: usage.input + (f.cachedInput ? 0 : usage.cachedInput) + (f.cacheWrite ? 0 : usage.cacheWrite),
      cachedInput: usage.cachedInput,
      cacheWrite: usage.cacheWrite,
      output: read.maxOutput > 0 ? usage.output : 0,
      requests: 1,
    };
    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? reported.id;
    const held = this.heldRoles(read);
    const used = held.filter((role) => quantity[role] > 0);
    // A call that recorded no tokens is not a call: the hold is released, its request line included.
    if (!used.some((role) => role !== "requests") && held.some((role) => role !== "requests")) return [];
    // The call's marker, on one line. Billing gives each settle line the first held line of its feature not yet
    // taken, under whose properties it records: the first settle line of held line 1's feature records over line 1,
    // which carries the marker, so that line alone has it. With none, it goes on the first line recorded.
    const lineOneFeature = f[held[0]];
    const ofLineOne = used.findIndex((role) => f[role] === lineOneFeature);
    const marked = ofLineOne >= 0 ? ofLineOne : 0;
    return used.map((role, i) => ({
      feature: f[role]!,
      quantity: decimal(quantity[role])!,
      properties: {
        // The rates key on the model the provider answered with (57 §7.1).
        model: reported.model ?? read.model,
        ...(requestId ? { request_id: requestId } : {}),
        ...(estimated.has(role) ? { estimated: true } : {}),
        ...(i === marked ? { [CALL]: true } : {}),
      },
    }));
  }

  /**
   * Writes the usage of a call that went ahead while billing did not answer,
   * once billing answers again (pontive-spec 56 §5.8; 57 §7.3): one
   * record-only consume per settle line, under `{transaction_id}:{n}`, n the
   * place in the hold of the line billing's settle would record it over,
   * with that held line's event type and properties, the call marker
   * included, and the settle line's over them. Billing records it without
   * deciding, so a call that already ran is never refused now. Once every
   * line is recorded, a hold whose answer was lost is released by
   * `transaction_id`, so it never expires at its estimate; a line billing
   * refused leaves it to expire, the backstop.
   */
  private writeLate(payer: Payer, hold: CreateHoldRequest, lines: SettleLineInput[], report: Reporter): Promise<void> {
    return this.engine.settler.recordHeld(payer, hold, lines, {
      until: this.engine.now() + OWED_RETRY_MS,
      onError: (e) => report(e, "record_only"),
    });
  }

  /** Frees what a failed attempt held, in the background. */
  private release(sink: Sink, payer: Payer, transactionId: string, report: Reporter): Promise<void> {
    const ttlMs = (this.o.holdTtl ?? DEFAULT_HOLD_TTL_S) * 1000;
    if (sink.kind === "hold") {
      return this.engine.settler.release(sink.holdId, { until: sink.until, onError: (e) => report(e, "release", sink.holdId) });
    }
    if (sink.kind === "late") {
      // A hold may have landed before billing stopped answering.
      return this.engine.settler.releaseByTransaction(payer, transactionId, {
        until: this.engine.now() + ttlMs,
        onError: (e) => report(e, "release_by_transaction"),
      });
    }
    return Promise.resolve();
  }

  /**
   * A hold whose answer was lost may have been made: it is released by its
   * transaction id in the background, as `pontive.transactions` does
   * (pontive-spec 56 §5.5), so it never expires at its worst case for a call
   * that was not sent. The SDK's retry keeps the id once that lands.
   */
  private lostAnswer(fingerprint: string, payer: Payer, transactionId: string, report: Reporter): void {
    const ttlMs = (this.o.holdTtl ?? DEFAULT_HOLD_TTL_S) * 1000;
    this.failedAttempt(
      fingerprint,
      transactionId,
      this.engine.settler.releaseByTransaction(payer, transactionId, {
        until: this.engine.now() + ttlMs,
        onError: (e) => report(e, "release_by_transaction"),
      }),
    );
  }

  /** Remembers a failed attempt for its SDK's retry; the retry keeps the transaction id once the release lands. */
  private failedAttempt(fingerprint: string, transactionId: string, released: Promise<void>): void {
    const previous = this.failed.get(fingerprint);
    const record: Failed = {
      callId: previous?.callId ?? transactionId,
      lastId: transactionId,
      at: this.engine.now(),
      freed: false,
      retries: previous?.retries ?? 0,
    };
    this.failed.set(fingerprint, record);
    void released.then(() => {
      record.freed = true;
    });
  }

  /**
   * The attempt's transaction id. A retry of a failed attempt keeps its
   * call's, which the release freed (57 §7.4, step 3); while that release is
   * still on its way, the retry takes `{id}-r{n}`, so it never meets the hold
   * being released.
   */
  private transactionId(out: Outgoing, body: Record<string, unknown>, fingerprint: string): string {
    const failed = this.failed.get(fingerprint);
    if (failed) {
      if (failed.freed) return failed.lastId;
      failed.retries++;
      return `${failed.callId}-r${failed.retries}`;
    }
    const sequence = ++this.sequence;
    const option = this.o.transactionId;
    let id: string;
    if (typeof option === "function") id = option({ url: out.url.toString(), body, sequence });
    else if (typeof option === "string") id = sequence === 1 ? option : `${option}.${sequence}`;
    else id = this.engine.newId();
    if (typeof id !== "string" || !TRANSACTION_ID.test(id))
      throw new TypeError("pontive: transactionId must be 1 to 120 printable ASCII characters");
    return id;
  }

  /** Every line's properties: the caller's, then the provider and the model (57 §7.1). */
  private properties(read: ReadRequest): Record<string, UsagePropertyValue> {
    // The call marker is the client's own: a caller's would mark every line.
    const { [CALL]: _marker, ...extra } = this.o.properties ?? {};
    return { ...extra, provider: extra.provider ?? read.provider, model: read.model };
  }

  private reporter(transactionId: string): Reporter {
    return (err, kind, holdId) => {
      const call: AIBackgroundCall = { kind, transactionId, ...(holdId ? { holdId } : {}) };
      if (this.o.onSettleError) {
        try {
          this.o.onSettleError(err, call);
        } catch {
          // A handler that throws must not take the queue down.
        }
        return;
      }
      const what = holdId ? `hold ${holdId}` : `transaction ${transactionId}`;
      this.engine.warn(
        `[pontive] the ${kind.replace(/_/g, " ")} of LLM call ${what} was not sent: ${(err as Error)?.message ?? String(err)}`,
      );
    };
  }

  /** Forgets attempts past the retry window, and the oldest past the bound. */
  private prune(now: number): void {
    for (const map of [this.failed, this.finals] as Map<string, { at: number }>[]) {
      for (const [key, value] of map) {
        if (now - value.at > RETRY_WINDOW_MS || map.size > MAX_REMEMBERED) map.delete(key);
      }
    }
  }
}

type Reporter = (err: unknown, kind: AIBackgroundCall["kind"], holdId?: string) => void;

/** Billing did not answer: no connection, or a 5xx. */
function unavailable(err: unknown): boolean {
  return err instanceof PontiveConnectionError || (err instanceof PontiveAPIError && err.status >= 500);
}

/** An answer retrying the call cannot change: a refusal, or billing's or the client's own `4xx`. */
function isFinal(err: unknown): boolean {
  if (err instanceof MeteredCallRefusedError || err instanceof UnmeteredCallError || err instanceof CustomerUnresolvedError) return true;
  return err instanceof PontiveAPIError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;
}

const featuresOf = (hold: CreateHoldRequest): string[] => [...new Set((hold.lines ?? []).map((l) => l.feature!))];

/** A count endpoint's key: its URL without the query. */
function countKey(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/** The request body as text: null when there is none, undefined when it cannot be read without consuming it. */
async function bodyText(input: RequestInfo | URL, init: RequestInit | undefined): Promise<string | null | undefined> {
  let body: unknown = init?.body;
  if (body === undefined && input instanceof Request) return input.body ? input.clone().text() : null;
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.text();
  return undefined;
}

/** Sends the request, with the client's body in place of the caller's when it changed it. */
function send(base: typeof fetch, out: Outgoing, rewritten: string | undefined): Promise<Response> {
  if (rewritten === undefined) return base(out.input, out.init);
  const headers = new Headers(out.headers);
  headers.delete("content-length");
  if (out.input instanceof Request) return base(new Request(out.input, { ...out.init, headers, body: rewritten }));
  return base(out.input, { ...out.init, headers, body: rewritten });
}

/**
 * Hands the stream back as it arrives, reading its usage on the way. Pulled
 * by the caller, so backpressure and a cancel reach the provider's stream;
 * `done` is told once, when the stream ends, fails or is cancelled.
 */
function observeStream(response: Response, read: ReadRequest, done: (usage: StreamUsage) => void): Response {
  const reader = response.body!.getReader();
  const parser = new SSEParser();
  const usage = new StreamUsage(read.format);
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    try {
      done(usage);
    } catch {
      // Settling must never break the caller's stream.
    }
  };
  const onEvent = (event: { data: string }): void => usage.event(event.data);
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done: end, value } = await reader.read();
          if (end) {
            parser.end(onEvent);
            finish();
            controller.close();
            return;
          }
          try {
            parser.push(value, onEvent);
          } catch {
            // A chunk the parser cannot read is passed through all the same.
          }
          controller.enqueue(value);
        } catch (err) {
          finish();
          controller.error(err);
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  if (response.url) Object.defineProperty(wrapped, "url", { value: response.url });
  return wrapped;
}

/** A short digest of a request body, to recognise its SDK's retry. */
function hash(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
  }
  return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}
