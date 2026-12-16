import type { RequestOptions } from "../management/core";
import { PontiveAPIError } from "../management/errors";
import type {
  CreateHoldRequest,
  CreateHoldResponse,
  Hold,
  ReleaseHoldByTransactionRequest,
  SettleHoldRequest,
  SettleHoldResponse,
  SettleLineInput,
} from "../management/generated/types";
import { payerKey, wirePayer, type OnUnavailableMemory, type Payer } from "./availability";
import { FinalError, retryable, type BackgroundQueue } from "./background";

/**
 * The hold-and-settle core (pontive-spec 56 §5.9, §6.1; 57 §7.3, §7.5): a
 * hold's settle and release, a release by `transaction_id`, and a hold made
 * and settled after the call when billing did not answer before it. Each is
 * sent through the background queue, off the response path, and retried
 * until billing answers or the hold's time is up.
 *
 * @internal Shared by `pontive.decisions` and the metered client.
 */

/** `pontive.billing.entitlements.holds`, as the core calls it. @internal */
export interface HoldsApi {
  create(body: CreateHoldRequest, options?: RequestOptions): PromiseLike<CreateHoldResponse>;
  settle(holdId: string, body: SettleHoldRequest, options?: RequestOptions): PromiseLike<SettleHoldResponse>;
  release(holdId: string, options?: RequestOptions): PromiseLike<Hold>;
  releaseByTransaction(body: ReleaseHoldByTransactionRequest, options?: RequestOptions): PromiseLike<Hold>;
}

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

/** A hold refused when it was made after the call; carries the hold's answer. */
export class HoldRefusedError extends Error {
  readonly code = "hold_refused";
  readonly reason: string;

  constructor(readonly answer: CreateHoldResponse) {
    super(`pontive: the hold made after billing answered again was refused: ${answer.reason ?? "refused"}`);
    this.name = "HoldRefusedError";
    this.reason = answer.reason ?? "refused";
  }
}

/** @internal */
export class HoldSettler {
  constructor(
    private readonly holds: HoldsApi,
    private readonly queue: BackgroundQueue,
    private readonly memory: OnUnavailableMemory,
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
   * Makes the hold after the call and settles it: for a call that went ahead
   * because billing did not answer and every feature's `on_unavailable`
   * allowed it (pontive-spec 56 §5.8). The same `transaction_id` and lines
   * answer a hold that did land before billing stopped answering, which is
   * then settled; a hold refused now is reported, and nothing is recorded.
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
}
