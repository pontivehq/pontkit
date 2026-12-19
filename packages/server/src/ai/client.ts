import { payerOf, type Payer } from "../transactions/availability";
import {
  attributionFromToken,
  CustomerUnresolvedError,
  required,
  type FromTokenOptions,
  type TokenPrincipal,
  type UsageAttribution,
} from "../management/usage";
import { Engine, type AIDeps, type MeteredFetch } from "./engine";
import type { MeteredFetchOptions } from "./options";

/**
 * `pontive.ai`: the metered LLM client (pontive-spec 57 §7.3). It hands the
 * OpenAI and Anthropic SDKs, and the Vercel AI SDK, a `fetch` that holds the
 * call's worst case before the provider is called, refuses it when the
 * Customer or its actor cannot pay, and settles the usage the provider
 * reports, streamed or not, off the response path.
 *
 * ```ts
 * import OpenAI from "openai";
 * import Anthropic from "@anthropic-ai/sdk";
 * import { MeteredCallRefusedError } from "@pontive/server/ai";
 *
 * const ai = pontive.ai.fromToken(principal); // per request, from the verified token
 * const anthropic = new Anthropic({ fetch: ai.fetch({ preset: "ai_credits_starter" }) });
 * const openai = new OpenAI({ fetch: ai.fetch({ feature: { input: "llm_input_tokens", output: "llm_output_tokens" } }) });
 *
 * try {
 *   await anthropic.messages.create({ model, max_tokens: 1024, messages });
 * } catch (err) {
 *   const refused = MeteredCallRefusedError.from(err);
 *   if (refused) return outOfCredits(refused.reason, refused.limit);
 *   throw err;
 * }
 *
 * await pontive.ai.close(); // as the process shuts down
 * ```
 *
 * Settles and releases go through the background queue `pontive.transactions`
 * uses: `flush()` or `close()` on either waits for both.
 */
export class AI {
  private readonly engine: Engine;

  /** @internal */
  constructor(deps: AIDeps) {
    this.engine = new Engine(deps);
  }

  /**
   * A binding for the calls made for one verified token: the token's
   * organization pays, unless `customerId` names the Customer that does, and
   * the usage is attributed from the token as `pontive.usage.fromToken`
   * attributes it (pontive-spec 33, *Who pays, by token*). Pass the principal
   * the resource server's middleware gave, never one built from an
   * unverified token.
   */
  fromToken(principal: TokenPrincipal, options: FromTokenOptions = {}): MeteredAI {
    required(principal?.sub, "principal.sub");
    const payer = payerOf(options.customerId, principal.orgId);
    return new MeteredAI(
      this.engine,
      () => {
        if (!payer) throw new CustomerUnresolvedError();
        return payer;
      },
      attributionFromToken(principal),
    );
  }

  /** A binding for calls a Customer you name pays for, attributed as you say. */
  forCustomer(customerId: string, attribution: UsageAttribution = {}): MeteredAI {
    required(customerId, "customerId");
    const payer: Payer = { customerId };
    return new MeteredAI(this.engine, () => payer, attribution);
  }

  /**
   * Waits for the settles and releases sent in the background, those of
   * answers still being read included; a stream is settled once its reader
   * finishes it. Never rejects. Await it before a serverless handler returns.
   */
  flush(): Promise<void> {
    return this.engine.flush();
  }

  /** Refuses further background work, then flushes. Call it as the process shuts down. */
  close(): Promise<void> {
    return this.engine.close();
  }
}

/** One binding: who pays and who used, for the `fetch`es it makes. */
export class MeteredAI {
  /** @internal */
  constructor(
    private readonly engine: Engine,
    private readonly payer: () => Payer,
    /** Who used, as each hold is attributed. */
    readonly attribution: UsageAttribution,
  ) {}

  /**
   * A `fetch` for a provider SDK's `fetch` option, metering every call to
   * `/chat/completions`, `/responses`, `/embeddings` and `/messages` under any
   * base URL; anything else passes through. Make one per binding: the calls
   * it makes are numbered for `transactionId`, and an SDK's retries are
   * recognised within it.
   */
  fetch(options: MeteredFetchOptions): MeteredFetch {
    return this.engine.fetch({ payer: this.payer, attribution: this.attribution }, options);
  }
}
