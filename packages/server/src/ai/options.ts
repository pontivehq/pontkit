import type { UsagePropertyValue } from "../management/usage";

/**
 * The features an LLM call's tokens are held and settled on, by token type
 * (pontive-spec 57 §7.1, §7.4). A token type without a feature of its own is
 * not a line: cached and cache-write input fold into `input`, and output or
 * requests not named are not metered.
 */
export interface AIFeatures {
  /** Input tokens: uncached, and cached and cache-write input when those have no feature of their own. */
  input?: string;
  /** Output tokens, reasoning included, as providers bill them. */
  output?: string;
  /** Input read from the provider's prompt cache. */
  cachedInput?: string;
  /** Input written to the provider's prompt cache. */
  cacheWrite?: string;
  /** One per call, on a `count` meter: `ai_requests` in the starter template, which Free allows 50 a month. */
  requests?: string;
}

/**
 * Named feature sets. `ai_credits_starter` is the `ai_credits_starter`
 * catalog template's four token features (pontive-spec 57 §7.1), each put
 * under `keyPrefix` when the catalog was rendered with one. Its
 * `ai_requests` is left out, since a package without that feature would
 * refuse every call `not_entitled`; add it with
 * `{ preset: "ai_credits_starter", feature: { requests: "ai_requests" } }`.
 */
export const AI_PRESETS = {
  ai_credits_starter: {
    input: "llm_input_tokens",
    cachedInput: "llm_cached_input_tokens",
    cacheWrite: "llm_cache_write_tokens",
    output: "llm_output_tokens",
  },
} as const satisfies Record<string, AIFeatures>;

export type AIPreset = keyof typeof AI_PRESETS;

/** The event type of every line, before any `keyPrefix`: the AI starter template's (pontive-spec 57 §7.1). */
export const EVENT_TYPE = "llm_call";

/** A catalog template's `key_prefix`, as billing takes it: empty, or a letter then up to 15 lowercase letters, digits and underscores. */
const KEY_PREFIX = /^[a-z][a-z0-9_]{0,15}$/;

/**
 * A key under a catalog template's `key_prefix`, as billing renders it
 * (billing-svc `internal/catalogtemplates/templates.go`, `joinKey`): the
 * name alone for no prefix, else the prefix less one trailing `_`, an `_`,
 * and the name. So `acme` and `acme_` both give `acme_llm_call`.
 */
export function joinKey(prefix: string | undefined, name: string): string {
  if (!prefix) return name;
  return `${prefix.endsWith("_") ? prefix.slice(0, -1) : prefix}_${name}`;
}

/** When the provider's count endpoint is called (pontive-spec 57 §7.4, OD-11). */
export type CountTokens = "near_limit" | "always" | "never";

/** What `transactionId` is given to work out a call's id. */
export interface MeteredRequest {
  /** The request's URL. */
  url: string;
  /** The request's body, parsed. */
  body: Record<string, unknown>;
  /** This fetch's calls so far, this one included: 1 for the first. */
  sequence: number;
}

/** What a failed background settle or release is about, for `onSettleError`. */
export interface AIBackgroundCall {
  /** `record_only`: the late write of a call that went ahead while billing did not answer. */
  kind: "settle" | "release" | "release_by_transaction" | "record_only";
  transactionId: string;
  holdId?: string;
}

/** Options of `fetch` (pontive-spec 57 §7.3). */
export interface MeteredFetchOptions {
  /**
   * The features to meter: one feature key for every token type, or a key per
   * type. With `preset`, merged over the preset's.
   */
  feature?: string | AIFeatures;
  /** A named feature set; see {@link AI_PRESETS}. */
  preset?: AIPreset;
  /**
   * The `key_prefix` the catalog template was rendered with, if any. Billing
   * puts it before every key the template renders, so it is put before the
   * event type, `llm_call`, and the preset's feature keys alike, as billing
   * joins them: `{prefix}_{name}`, one trailing `_` of the prefix dropped.
   * Keys given in `feature` are used as given. Empty, or 1 to 16 lowercase
   * letters, digits and underscores starting with a letter.
   */
  keyPrefix?: string;
  /**
   * The call's transaction id, which a hold is keyed on and its usage events
   * are named after (`{transactionId}:{n}`). Default: one generated per call.
   * A function is asked once per call. A string is the first call's id; a
   * fetch that makes more calls numbers the rest `{transactionId}.2`,
   * `{transactionId}.3` and so on. A provider SDK's retry of a call keeps the
   * call's id. At most 120 printable ASCII characters.
   */
  transactionId?: string | ((request: MeteredRequest) => string);
  /**
   * Extra properties on every line's usage event (`event_type: llm_call`, under any `keyPrefix`).
   * `provider` may be replaced, for a gateway; `model` is always the call's,
   * and `call`, the marker of one event per call, is the client's own.
   */
  properties?: Record<string, UsagePropertyValue>;
  /** Seconds a hold lives unsettled, 30 to 3600. Default: billing's, 600. */
  holdTtl?: number;
  /** Output held for an OpenAI request that sets no maximum. Default 4096. */
  defaultMaxOutputTokens?: number;
  /** When to call the provider's count endpoint. Default `near_limit`. */
  countTokens?: CountTokens;
  /** The hold's `estimate_margin`: how far an estimate may be off before it is counted. Default 0.5. */
  countMargin?: number;
  /** UTF-8 bytes of text per token, in the estimate. Default 3. */
  estimateDivisor?: number;
  /** Tokens allowed for each image, file, document or audio part, in the estimate. Default 1600. */
  estimatePartTokens?: number;
  /**
   * Told when a settle or release in the background is given up: billing
   * refused it, or did not answer before the hold expired. The hold then
   * expires at its held amounts. Default: a warning on the console.
   */
  onSettleError?: (err: unknown, call: AIBackgroundCall) => void;
  /**
   * Refuse, with `UnmeteredCallError`, a request on a metered path that the
   * client cannot meter, rather than send it unmetered with a warning.
   */
  strict?: boolean;
  /** The `fetch` the provider is called with. Default: the global `fetch`. */
  fetch?: typeof fetch;
}

/** The defaults (pontive-spec 57 §7.3, §7.4, OD-11). */
export const DEFAULTS = {
  defaultMaxOutputTokens: 4096,
  countTokens: "near_limit" as CountTokens,
  countMargin: 0.5,
  estimateDivisor: 3,
  estimatePartTokens: 1600,
};

/** The features to meter, from `feature` and `preset`, the preset's under `keyPrefix`; throws when none is named. */
export function resolveFeatures(options: Pick<MeteredFetchOptions, "feature" | "preset" | "keyPrefix">): AIFeatures {
  const prefix = checkedKeyPrefix(options.keyPrefix);
  const preset = options.preset ? AI_PRESETS[options.preset] : undefined;
  if (options.preset && !preset) throw new TypeError(`pontive: unknown preset ${options.preset}`);
  const own: AIFeatures =
    typeof options.feature === "string" ? { input: options.feature, output: options.feature } : (options.feature ?? {});
  const merged: AIFeatures = Object.fromEntries(Object.entries(preset ?? {}).map(([role, key]) => [role, joinKey(prefix, key)]));
  for (const key of ["input", "output", "cachedInput", "cacheWrite", "requests"] as const) {
    const value = own[key];
    if (value !== undefined) {
      if (typeof value !== "string" || !value) throw new TypeError(`pontive: feature.${key} must be a feature key`);
      merged[key] = value;
    }
  }
  if (!merged.input && !merged.output && !merged.requests) {
    throw new TypeError("pontive: fetch needs a feature or a preset: the features the call's tokens are held on");
  }
  return merged;
}

/** The key prefix, checked as billing checks the template parameter; undefined for none. */
export function checkedKeyPrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined || prefix === "") return undefined;
  if (typeof prefix !== "string" || !KEY_PREFIX.test(prefix)) {
    throw new TypeError("pontive: keyPrefix must be empty, or 1 to 16 lowercase letters, digits and underscores starting with a letter");
  }
  return prefix;
}
