import type { RequestOptions } from "../management/core";
import { PontiveAPIError } from "../management/errors";
import type {
  ConsumeEntitlementRequest,
  ConsumeEntitlementResponse,
  CreateHoldRequest,
  CreateHoldResponse,
  Hold,
  HoldLineInput,
  ReleaseHoldByTransactionRequest,
  SettleHoldRequest,
  SettleHoldResponse,
  SettleLineInput,
} from "../management/generated/types";
import { payerKey, wirePayer, type OnUnavailableMemory, type Payer } from "./availability";
import { FinalError, retryable, type BackgroundQueue } from "./background";

/**
 * The hold-and-settle core (pontive-spec 56 §5.8, §5.9, §6.1; 57 §7.3, §7.5):
 * a hold's settle and release, a release by `transaction_id`, and the late
 * write, billing's record-only consume, for a call that went ahead while
 * billing did not answer. Each is sent through the background queue, off the
 * response path, and retried until billing answers or its time is up.
 *
 * @internal Shared by `pontive.transactions` and the metered client.
 */

/** `pontive.billing.entitlements.holds`, as the core calls it. @internal */
export interface HoldsApi {
  create(body: CreateHoldRequest, options?: RequestOptions): PromiseLike<CreateHoldResponse>;
  settle(holdId: string, body: SettleHoldRequest, options?: RequestOptions): PromiseLike<SettleHoldResponse>;
  release(holdId: string, options?: RequestOptions): PromiseLike<Hold>;
  releaseByTransaction(body: ReleaseHoldByTransactionRequest, options?: RequestOptions): PromiseLike<Hold>;
}

/** `pontive.billing.entitlements.consume`, as the late write calls it. @internal */
export type ConsumeApi = (body: ConsumeEntitlementRequest, options?: RequestOptions) => PromiseLike<ConsumeEntitlementResponse>;

/** How long a background job is retried, and whom it tells when it gives up. */
export interface BackgroundTerms {
  /** Milliseconds since the epoch. */
  until: number;
  onError: (err: unknown) => void;
}

/** Each attempt is one request: the queue does the retrying, so it can stop at the deadline. */
const ONCE: RequestOptions = { maxRetries: 0 };

/** One attempt: an answer retrying cannot change is final. */
async function attempt<T>(send: () => PromiseLike<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    throw retryable(err) ? err : new FinalError(err);
  }
}

const isCode = (err: unknown, ...codes: string[]): boolean =>
  err instanceof PontiveAPIError && err.code !== undefined && codes.includes(err.code);

/** A hold refused when it was made again to settle a replay; carries the hold's answer. */
export class HoldRefusedError extends Error {
  readonly code = "hold_refused";
  readonly reason: string;

  constructor(readonly answer: CreateHoldResponse) {
    super(`pontive: the hold made again to settle was refused: ${answer.reason ?? "refused"}`);
    this.name = "HoldRefusedError";
    this.reason = answer.reason ?? "refused";
  }
}

/**
 * A late write's settle line the hold has no line for: billing's settle
 * refuses such lines with `hold_lines_invalid`, and so does the late write,
 * which then records nothing.
 */
export class HoldLinesInvalidError extends Error {
  readonly code = "hold_lines_invalid";

  constructor(message: string) {
    super(`pontive: hold_lines_invalid: ${message}`);
    this.name = "HoldLinesInvalidError";
  }
}

/** @internal */
export class HoldSettler {
  constructor(
    private readonly holds: HoldsApi,
    private readonly queue: BackgroundQueue,
    private readonly memory: OnUnavailableMemory,
    private readonly consume: ConsumeApi,
  ) {}

  /** Records the call's actual usage on its hold, once (`POST /v1/entitlements/holds/{hold_id}/settle`). */
  settle(holdId: string, lines: SettleLineInput[], terms: BackgroundTerms): Promise<void> {
    return this.queue.add({
      key: `settle:${holdId}`,
      ...terms,
      attempt: async () => {
        await attempt(() => this.holds.settle(holdId, { lines }, ONCE));
      },
    });
  }

  /** Releases a hold whose call did not run: records nothing. */
  release(holdId: string, terms: BackgroundTerms): Promise<void> {
    return this.queue.add({
      key: `release:${holdId}`,
      ...terms,
      attempt: async () => {
        await attempt(() => this.holds.release(holdId, ONCE));
      },
    });
  }

  /**
   * Releases the payer's hold for `transactionId`, for a caller that never
   * received its id (pontive-spec 56 §5.5). `hold_not_found`, the usual
   * answer, means nothing was held; `hold_closed` means it was settled or
   * expired and keeps its usage. Neither is an error.
   */
  releaseByTransaction(payer: Payer, transactionId: string, terms: BackgroundTerms): Promise<void> {
    return this.queue.add({
      key: `release-transaction:${payerKey(payer)}:${transactionId}`,
      ...terms,
      attempt: async () => {
        try {
          await attempt(() => this.holds.releaseByTransaction({ ...wirePayer(payer), transaction_id: transactionId }, ONCE));
        } catch (err) {
          if (err instanceof FinalError && isCode(err.error, "hold_not_found", "hold_closed")) return;
          throw err;
        }
      },
    });
  }

  /**
   * Makes the hold again and settles it, for an allowed hold-mode decision
   * whose answer named no hold: the same `transaction_id`, `call_digest` and
   * lines answer the hold that was made, which is then settled; a hold
   * refused now is reported, and nothing is recorded.
   */
  holdAndSettle(payer: Payer, hold: CreateHoldRequest, lines: SettleLineInput[], terms: BackgroundTerms): Promise<void> {
    return this.queue.add({
      key: `hold-settle:${payerKey(payer)}:${hold.transaction_id}`,
      ...terms,
      attempt: async () => {
        const answer = await attempt(() => this.holds.create(hold, ONCE));
        this.memory.rememberAnswer(payer, undefined, answer);
        const holdId = answer.hold?.hold_id;
        if (!answer.allowed || !holdId) throw new FinalError(new HoldRefusedError(answer));
        // A replay of a hold already settled, released or expired: its usage is recorded as it closed.
        if (answer.hold?.status && answer.hold.status !== "held") return;
        // A retry of a settle that landed answers its first result.
        await attempt(() => this.holds.settle(holdId, { lines }, ONCE));
      },
    });
  }

  /**
   * The late write in `consume` mode (pontive-spec 56 §5.8): the consume of a
   * call that went ahead while billing did not answer, sent once it does as
   * billing's record-only consume, under the call's plain `transaction_id`.
   * It records without deciding, so a call that already ran is never refused
   * now, and it answers the event of a consume that did land under that id,
   * replayed, so the usage is recorded once. A decision's carries the call's
   * `call_digest`, which billing compares with the one a consume that landed
   * kept, though a record-only consume is exempt from the replay window and
   * count.
   */
  recordConsume(payer: Payer, body: ConsumeEntitlementRequest, terms: BackgroundTerms): Promise<void> {
    const record: ConsumeEntitlementRequest = { ...body, record_only: true };
    return this.queue.add({
      key: `record:${payerKey(payer)}:${body.transaction_id}`,
      ...terms,
      attempt: async () => {
        const answer = await attempt(() => this.consume(record, ONCE));
        this.memory.rememberAnswer(payer, body.feature, answer);
      },
    });
  }

  /**
   * The late write in `hold` mode (pontive-spec 56 §5.8; 57 §7.3): the
   * settle of a call that went ahead while billing did not answer its hold,
   * sent once billing answers as one record-only consume per line above
   * zero. Each line is numbered as billing's settle numbers it, by the first
   * held line of its feature not yet taken, and recorded under that line's
   * settle id, `{transaction_id}:{n}`, with the held line's event type and
   * its properties, the line's merged over them, as a settle records them.
   * So a hold that did land, and is settled later, answers the events
   * recorded here and records each line once.
   *
   * Once every line above zero is recorded, the hold a lost answer may have
   * left is released by `transaction_id` in the same job: a release records
   * nothing and closes the hold, so it never expires at its held amounts,
   * which would record a line the settle left out or at zero at its estimate,
   * held line 1's call marker with it, and would keep its amounts held for
   * its TTL. Each line carries the hold's `call_digest` when it has one, a
   * decision's always, which billing compares with the one the hold kept. `hold_not_found`, the usual answer, means nothing was held;
   * `hold_closed`, that it was settled or expired first, keeping its usage.
   *
   * The lines are sent in order, one request each; a line recorded is not
   * sent again when the rest is retried. A line billing refuses is reported,
   * the others are still recorded, and the hold is not released: it is left
   * to expire at its held amounts, the backstop. A line the hold lacks is
   * refused, as billing's settle refuses it, and nothing is recorded or
   * released.
   */
  recordHeld(payer: Payer, hold: CreateHoldRequest, lines: SettleLineInput[], terms: BackgroundTerms): Promise<void> {
    let records: ConsumeEntitlementRequest[];
    try {
      records = lateRecords(payer, hold, lines);
    } catch (err) {
      tell(terms, err);
      return Promise.resolve();
    }
    const sent = new Set<number>();
    let refused = false;
    return this.queue.add({
      key: `record-hold:${payerKey(payer)}:${hold.transaction_id}`,
      ...terms,
      attempt: async () => {
        for (const [i, record] of records.entries()) {
          if (sent.has(i)) continue;
          try {
            const answer = await attempt(() => this.consume(record, ONCE));
            this.memory.rememberAnswer(payer, record.feature, answer);
          } catch (err) {
            // A line billing may still take is asked again, with the lines after it; a refusal is told, and the rest go on.
            if (!(err instanceof FinalError)) throw err;
            refused = true;
            tell(terms, err.error);
          }
          sent.add(i);
        }
        // A line not recorded leaves the hold to expire at its held amounts, the backstop.
        if (refused) return;
        try {
          await attempt(() => this.holds.releaseByTransaction({ ...wirePayer(payer), transaction_id: hold.transaction_id }, ONCE));
        } catch (err) {
          if (err instanceof FinalError && isCode(err.error, "hold_not_found", "hold_closed")) return;
          throw err;
        }
      },
    });
  }
}

/** Tells a job's `onError`; a handler that throws must not take the queue down. */
function tell(terms: BackgroundTerms, err: unknown): void {
  try {
    terms.onError(err);
  } catch {
    // Ignored, as the queue ignores it.
  }
}

/** A decimal string of zero: a settle line of zero records nothing. */
const ZERO = /^[+-]?0*(\.0*)?$/;

/**
 * The record-only consumes of a hold's late settle: one per line above zero,
 * numbered as billing's settle numbers it, each to the first held line of
 * its feature not yet taken (57 §7.5, Settle). Throws
 * {@link HoldLinesInvalidError} for a line the hold lacks.
 *
 * @internal
 */
export function lateRecords(payer: Payer, hold: CreateHoldRequest, lines: SettleLineInput[]): ConsumeEntitlementRequest[] {
  const held: HoldLineInput[] = hold.lines ?? [];
  if (lines.length > held.length) {
    throw new HoldLinesInvalidError(`the hold has ${held.length} lines; the settle names ${lines.length}`);
  }
  const taken = new Array<boolean>(held.length).fill(false);
  const attribution = {
    ...(hold.actor ? { actor: hold.actor } : {}),
    ...(hold.on_behalf_of ? { on_behalf_of: hold.on_behalf_of } : {}),
    ...(hold.third_party_client_id ? { third_party_client_id: hold.third_party_client_id } : {}),
    ...(hold.via ? { via: hold.via } : {}),
  };
  const out: ConsumeEntitlementRequest[] = [];
  for (const line of lines) {
    const n = held.findIndex((h, i) => !taken[i] && h.feature === line.feature);
    if (n < 0) throw new HoldLinesInvalidError(`the hold holds no line of feature ${line.feature} to settle`);
    taken[n] = true;
    if (line.quantity !== undefined && ZERO.test(line.quantity)) continue;
    const properties = { ...asObject(held[n]!.properties), ...asObject(line.properties) };
    out.push({
      ...wirePayer(payer),
      feature: line.feature,
      ...(line.quantity !== undefined ? { quantity: line.quantity } : {}),
      transaction_id: `${hold.transaction_id}:${n + 1}`,
      ...(hold.call_digest ? { call_digest: hold.call_digest } : {}),
      ...(held[n]!.event_type ? { event_type: held[n]!.event_type } : {}),
      ...(Object.keys(properties).length ? { properties } : {}),
      ...attribution,
      record_only: true,
    });
  }
  return out;
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
