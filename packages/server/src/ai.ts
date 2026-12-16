/**
 * `@pontive/server/ai`: the metered LLM client's errors, presets and types
 * (pontive-spec 57 §7.3). The client itself is `pontive.ai`, on the
 * management client:
 *
 * ```ts
 * import Anthropic from "@anthropic-ai/sdk";
 * import { Pontive } from "@pontive/server";
 * import { MeteredCallRefusedError } from "@pontive/server/ai";
 *
 * const pontive = new Pontive();
 * const anthropic = new Anthropic({ fetch: pontive.ai.fromToken(principal).fetch({ preset: "ai_credits_starter" }) });
 * ```
 *
 * It needs no provider SDK: it is a `fetch`, which the OpenAI and Anthropic
 * SDKs and the Vercel AI SDK each take.
 */
export { AI, MeteredAI } from "./ai/client";
export type { MeteredFetch } from "./ai/engine";
export { MeteredCallRefusedError, UnmeteredCallError } from "./ai/errors";
export {
  AI_PRESETS,
  type AIBackgroundCall,
  type AIFeatures,
  type AIPreset,
  type CountTokens,
  type MeteredFetchOptions,
  type MeteredRequest,
} from "./ai/options";
