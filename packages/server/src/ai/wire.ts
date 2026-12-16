/**
 * The four wire formats the metered client reads (pontive-spec 57 §7.3,
 * §7.4): OpenAI Chat Completions, OpenAI Responses, OpenAI Embeddings and
 * Anthropic Messages, recognised by the request's path under any base URL.
 * For each it reads the request (the model, the most output it can produce,
 * whether it streams, its input), estimates the input, builds the provider's
 * free count request where there is one, and reads the usage the answer
 * reports, streamed or not.
 *
 * Provider facts relied on, read 2026-12-16:
 * - Anthropic Messages `usage`: `input_tokens` (after the last cache
 *   breakpoint), `cache_read_input_tokens`, `cache_creation_input_tokens`,
 *   `output_tokens`; the total input is the sum of the three input fields
 *   (platform.claude.com/docs/en/build-with-claude/prompt-caching). A stream
 *   reports usage in `message_start`'s message and, cumulatively, in
 *   `message_delta` (platform.claude.com/docs/en/build-with-claude/streaming).
 * - `POST /v1/messages/count_tokens` takes `model`, `messages`, `system`,
 *   `tools`, `tool_choice`, `thinking`, `output_config`, `speed` and
 *   `cache_control`, answers `{ input_tokens }`, and refuses server tools
 *   other than the advisor tool, the MCP connector, and `image` or
 *   `document` blocks with a `url` or `file` source
 *   (platform.claude.com/docs/en/build-with-claude/token-counting;
 *   platform.claude.com/docs/en/api/messages/count_tokens).
 * - OpenAI Chat Completions `usage`: `prompt_tokens`, `completion_tokens`,
 *   `prompt_tokens_details.cached_tokens` and `.cache_write_tokens`; a stream
 *   reports it only with `stream_options.include_usage`, in a chunk before
 *   `data: [DONE]` (developers.openai.com/api/reference/resources/chat).
 * - OpenAI Responses `usage`: `input_tokens`, with
 *   `input_tokens_details.cached_tokens` and `.cache_write_tokens`, and
 *   `output_tokens`, reasoning included; a stream reports it in
 *   `response.completed`, `response.incomplete` or `response.failed`. Input
 *   tokens are each billed at one rate: uncached, cached or cache write
 *   (developers.openai.com/api/docs/guides/prompt-caching).
 * - `POST /v1/responses/input_tokens` takes the request's `model`, `input`,
 *   `instructions`, `tools`, `tool_choice`, `parallel_tool_calls`,
 *   `previous_response_id`, `conversation`, `reasoning`, `text`,
 *   `truncation`, `personality` and `access_programs`, not
 *   `max_output_tokens`, and answers `{ object: "response.input_tokens",
 *   input_tokens }` (developers.openai.com/api/docs/guides/token-counting).
 *
 * @internal
 */

/** A wire format the metered client reads. */
export type WireFormat = "openai_chat" | "openai_responses" | "openai_embeddings" | "anthropic_messages";

/** The paths each format is recognised by, as the request's path ends. */
const SUFFIXES: Array<[string, WireFormat]> = [
  ["/chat/completions", "openai_chat"],
  ["/responses", "openai_responses"],
  ["/embeddings", "openai_embeddings"],
  ["/messages", "anthropic_messages"],
];

/** The providers' free count endpoints, which are never metered themselves. */
const COUNT_SUFFIXES = ["/messages/count_tokens", "/responses/input_tokens"];

/** The format a `POST` to this URL speaks, or undefined when the client does not meter it. */
export function wireFormatOf(method: string, url: URL): WireFormat | undefined {
  if (method.toUpperCase() !== "POST") return undefined;
  const path = url.pathname.replace(/\/+$/, "");
  // OpenAI's Assistants threads take messages at `/threads/{id}/messages`, which is no LLM call.
  if (/\/threads\/[^/]+\/messages$/.test(path)) return undefined;
  return SUFFIXES.find(([suffix]) => path.endsWith(suffix))?.[1];
}

/** Whether a URL is a provider's count endpoint, which costs nothing. */
export function isCountEndpoint(url: URL): boolean {
  const path = url.pathname.replace(/\/+$/, "");
  return COUNT_SUFFIXES.some((suffix) => path.endsWith(suffix));
}

/** The provider a format bills as: the `provider` property of the call's usage. */
export function providerOf(format: WireFormat): "openai" | "anthropic" {
  return format === "anthropic_messages" ? "anthropic" : "openai";
}

/** How the input is estimated (pontive-spec 57 §7.4, OD-11). */
export interface EstimateOptions {
  /** UTF-8 bytes of text per token. */
  divisor: number;
  /** Tokens allowed for each image, file, document or audio part. */
  partTokens: number;
}

/** What the client reads from a metered request. */
export interface ReadRequest {
  format: WireFormat;
  provider: "openai" | "anthropic";
  model: string;
  stream: boolean;
  /** The most output the call can produce, or the default when the request sets none; 0 for embeddings. */
  maxOutput: number;
  /** The input, estimated, at least 1. */
  inputEstimate: number;
  /** Whether `inputEstimate` is an estimate; embeddings sent as token arrays are exact. */
  estimated: boolean;
  /** The provider's count request, when the request can be counted there. */
  count?: { url: string; body: string };
  /** The body to send in place of the caller's, when the client changed it (`include_usage`). */
  rewritten?: string;
}

const RECORD = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * Reads a metered request's body. Returns a reason in place of the request
 * when the body is not one the client can meter: not a JSON object, or no
 * model.
 */
export function readRequest(
  format: WireFormat,
  url: URL,
  body: unknown,
  options: EstimateOptions & { defaultMaxOutputTokens: number },
): ReadRequest | { unreadable: string } {
  if (!RECORD(body)) return { unreadable: "the request body is not a JSON object" };
  const model = str(body.model) ?? (format === "anthropic_messages" ? undefined : azureDeployment(url));
  if (!model) return { unreadable: "the request names no model" };
  const stream = body.stream === true;

  const input = estimateInput(format, body, options);
  const read: ReadRequest = {
    format,
    provider: providerOf(format),
    model,
    stream,
    maxOutput: maxOutputOf(format, body, options.defaultMaxOutputTokens),
    inputEstimate: Math.max(1, input.tokens),
    estimated: input.estimated,
  };

  const count = countRequest(format, url, body);
  if (count) read.count = count;

  // OpenAI streams Chat Completions usage only when asked: ask, unless the caller said no (57 §7.4, step 1).
  if (format === "openai_chat" && stream) {
    const options = body.stream_options;
    if (options === undefined || options === null) {
      read.rewritten = JSON.stringify({ ...body, stream_options: { include_usage: true } });
    } else if (RECORD(options) && options.include_usage === undefined) {
      read.rewritten = JSON.stringify({ ...body, stream_options: { ...options, include_usage: true } });
    }
  }
  return read;
}

/** Azure OpenAI names the model by its deployment, in the path: `/openai/deployments/{deployment}/…`. */
function azureDeployment(url: URL): string | undefined {
  const m = /\/deployments\/([^/]+)\//.exec(url.pathname);
  return m ? decodeURIComponent(m[1]) : undefined;
}

/** The most output a request can produce: its own cap, else the default; times `n` for Chat Completions. */
function maxOutputOf(format: WireFormat, body: Record<string, unknown>, defaultMax: number): number {
  switch (format) {
    case "openai_embeddings":
      return 0;
    case "anthropic_messages":
      return num(body.max_tokens) ?? defaultMax;
    case "openai_responses":
      return num(body.max_output_tokens) ?? defaultMax;
    case "openai_chat": {
      const cap = num(body.max_completion_tokens) ?? num(body.max_tokens) ?? defaultMax;
      const n = num(body.n);
      return cap * (n && n > 1 ? Math.floor(n) : 1);
    }
  }
}

// --- the estimate (57 §7.4, OD-11) --------------------------------------------------------------

/** Parts priced by size, not by bytes of text: each takes the fixed allowance. */
const MEDIA = new Set(["image", "image_url", "input_image", "document", "file", "input_file", "input_audio", "audio", "container_upload"]);
/** Fields that carry ids, enums or signatures, not text the model reads. */
const NOT_TEXT = new Set([
  "type",
  "role",
  "id",
  "tool_use_id",
  "call_id",
  "cache_control",
  "signature",
  "media_type",
  "detail",
  "status",
  "prompt_cache_breakpoint",
]);

/** UTF-8 length of a string, without encoding it. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

interface Tally {
  bytes: number;
  parts: number;
  /** Tokens given as token ids, which need no estimate. */
  exact: number;
}

/** Text in any shape of content: strings counted by bytes, media parts by the allowance. */
function walk(v: unknown, t: Tally): void {
  if (typeof v === "string") {
    t.bytes += utf8Length(v);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) walk(x, t);
    return;
  }
  if (!RECORD(v)) return;
  const type = v.type;
  if (typeof type === "string" && MEDIA.has(type)) {
    // A plain-text or content document is text the model reads; any other is priced by its size.
    const source = v.source;
    if (type === "document" && RECORD(source) && (source.type === "text" || source.type === "content")) {
      walk(source.data ?? source.content, t);
      walk(v.title, t);
      walk(v.context, t);
      return;
    }
    t.parts++;
    return;
  }
  for (const [k, x] of Object.entries(v)) if (!NOT_TEXT.has(k)) walk(x, t);
}

/** A definition the model reads whole, keys included: tools and output schemas. */
function definition(v: unknown, t: Tally): void {
  if (v === undefined || v === null) return;
  try {
    t.bytes += utf8Length(JSON.stringify(v));
  } catch {
    // An unserialisable value is not something the provider will be sent either.
  }
}

function estimateInput(format: WireFormat, body: Record<string, unknown>, o: EstimateOptions): { tokens: number; estimated: boolean } {
  const t: Tally = { bytes: 0, parts: 0, exact: 0 };
  switch (format) {
    case "anthropic_messages":
      walk(body.system, t);
      walk(body.messages, t);
      definition(body.tools, t);
      break;
    case "openai_chat":
      walk(body.messages, t);
      definition(body.tools ?? body.functions, t);
      definition(body.response_format, t);
      break;
    case "openai_responses":
      walk(body.instructions, t);
      walk(body.input, t);
      definition(body.tools, t);
      definition(RECORD(body.text) ? body.text.format : undefined, t);
      break;
    case "openai_embeddings": {
      // Strings, or token ids: a list of numbers, or a list of such lists.
      const input = body.input;
      const items = Array.isArray(input) && input.length > 0 && typeof input[0] !== "number" ? input : [input];
      for (const item of items) {
        if (Array.isArray(item) && item.every((x) => typeof x === "number")) t.exact += item.length;
        else walk(item, t);
      }
      break;
    }
  }
  const divisor = o.divisor > 0 ? o.divisor : 3;
  return {
    tokens: t.exact + Math.ceil(t.bytes / divisor) + t.parts * Math.max(0, o.partTokens),
    estimated: t.bytes > 0 || t.parts > 0,
  };
}

// --- the count endpoints (57 §7.4, OD-11) -------------------------------------------------------

/** The request fields Anthropic's count endpoint takes. */
const ANTHROPIC_COUNT_FIELDS = [
  "model",
  "messages",
  "system",
  "tools",
  "tool_choice",
  "thinking",
  "output_config",
  "speed",
  "cache_control",
];
/** The request fields OpenAI's input-token count takes. */
const OPENAI_COUNT_FIELDS = [
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "previous_response_id",
  "conversation",
  "reasoning",
  "text",
  "truncation",
  "personality",
  "access_programs",
];
/** Anthropic tool types the count endpoint takes: client tools, Anthropic-defined client tools, the advisor. */
const COUNTABLE_TOOL = /^(custom$|bash_|text_editor_|computer_|memory_|advisor_)/;

/** The count endpoint's URL beside the request's: the same base URL and query. */
function siblingURL(url: URL, segment: string): string {
  const next = new URL(url.toString());
  next.pathname = `${url.pathname.replace(/\/+$/, "")}/${segment}`;
  return next.toString();
}

const pick = (body: Record<string, unknown>, fields: string[]): Record<string, unknown> =>
  Object.fromEntries(fields.filter((f) => body[f] !== undefined).map((f) => [f, body[f]]));

/** The provider's count request for this call, or undefined when the provider has none or it cannot take this request. */
function countRequest(format: WireFormat, url: URL, body: Record<string, unknown>): { url: string; body: string } | undefined {
  if (format === "anthropic_messages") {
    if (!anthropicCountable(body)) return undefined;
    return { url: siblingURL(url, "count_tokens"), body: JSON.stringify(pick(body, ANTHROPIC_COUNT_FIELDS)) };
  }
  if (format === "openai_responses") {
    // A stored prompt's text is not in the body, and the count takes no `prompt`.
    if (body.prompt !== undefined && body.prompt !== null) return undefined;
    return { url: siblingURL(url, "input_tokens"), body: JSON.stringify(pick(body, OPENAI_COUNT_FIELDS)) };
  }
  // Chat Completions and Embeddings have no count endpoint: the estimate stands.
  return undefined;
}

/**
 * Whether Anthropic's count endpoint takes this request: no server tool but
 * the advisor, no MCP connector, no `image` or `document` with a `url` or
 * `file` source. Such a request is never sent there, nor stripped and
 * counted in part, since what remains may not be a valid request.
 */
function anthropicCountable(body: Record<string, unknown>): boolean {
  if (body.mcp_servers !== undefined && body.mcp_servers !== null) return false;
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      const type = RECORD(tool) ? tool.type : undefined;
      if (type !== undefined && type !== null && !(typeof type === "string" && COUNTABLE_TOOL.test(type))) return false;
    }
  }
  return !hasUncountableSource(body.messages) && !hasUncountableSource(body.system);
}

function hasUncountableSource(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasUncountableSource);
  if (!RECORD(v)) return false;
  if (v.type === "container_upload") return true;
  if ((v.type === "image" || v.type === "document") && RECORD(v.source) && (v.source.type === "url" || v.source.type === "file"))
    return true;
  return Object.values(v).some(hasUncountableSource);
}

/** The count an endpoint answered: `input_tokens`, for both providers. */
export function countOf(answer: unknown): number | undefined {
  return RECORD(answer) ? num(answer.input_tokens) : undefined;
}

// --- usage --------------------------------------------------------------------------------------

/**
 * Tokens by type, as the client settles them: `input` is the input billed at
 * the uncached rate only, beside the cached and cache-write input; `output`
 * includes reasoning, as providers bill it.
 */
export interface TokenUsage {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

/** What an answer, or a stream so far, reported. */
export interface Reported {
  /** The usage, as the provider last reported it. */
  usage?: Partial<TokenUsage>;
  /** The model that answered, which the rates key on (57 §7.1). */
  model?: string;
  /** The answer's id: `msg_…`, `chatcmpl-…`, `resp_…`. */
  id?: string;
}

/** Usage in the format's own shape, mapped to tokens by type; a field the provider left out stays unset. */
export function mapUsage(format: WireFormat, u: unknown): Partial<TokenUsage> | undefined {
  if (!RECORD(u)) return undefined;
  if (format === "anthropic_messages") {
    const out: Partial<TokenUsage> = {};
    const input = num(u.input_tokens);
    const cached = num(u.cache_read_input_tokens);
    const write = num(u.cache_creation_input_tokens);
    const output = num(u.output_tokens);
    if (input !== undefined) out.input = input;
    if (cached !== undefined) out.cachedInput = cached;
    if (write !== undefined) out.cacheWrite = write;
    if (output !== undefined) out.output = output;
    return out;
  }
  // OpenAI counts cached and cache-write tokens inside the input; each is billed at one rate.
  const total = format === "openai_responses" ? num(u.input_tokens) : num(u.prompt_tokens);
  const details = (format === "openai_responses" ? u.input_tokens_details : u.prompt_tokens_details) as unknown;
  const cached = RECORD(details) ? (num(details.cached_tokens) ?? 0) : 0;
  const write = RECORD(details) ? (num(details.cache_write_tokens) ?? 0) : 0;
  const output = format === "openai_responses" ? num(u.output_tokens) : format === "openai_chat" ? num(u.completion_tokens) : 0;
  if (total === undefined && output === undefined) return undefined;
  return {
    ...(total !== undefined ? { input: Math.max(0, total - cached - write), cachedInput: cached, cacheWrite: write } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

/** What a non-streamed answer reports. */
export function reportedByBody(format: WireFormat, body: unknown): Reported {
  if (!RECORD(body)) return {};
  const usage = mapUsage(format, body.usage);
  return {
    ...(usage ? { usage } : {}),
    ...(str(body.model) ? { model: str(body.model) } : {}),
    ...(str(body.id) ? { id: str(body.id) } : {}),
  };
}

/**
 * Follows a stream's events: the last usage the provider reported, and how
 * many content deltas arrived, for a stream that ends without usage.
 */
export class StreamUsage {
  /** The usage reported so far: Anthropic's `message_start` then each cumulative `message_delta`. */
  readonly reported: Reported = {};
  /** Whether the provider's final usage arrived. */
  final = false;
  /** Content deltas received: text, tool input, reasoning. */
  deltas = 0;

  constructor(private readonly format: WireFormat) {}

  /** Reads one event's data. */
  event(data: string): void {
    if (data === "[DONE]") return;
    let e: unknown;
    try {
      e = JSON.parse(data);
    } catch {
      return;
    }
    if (!RECORD(e)) return;
    switch (this.format) {
      case "anthropic_messages":
        return this.anthropic(e);
      case "openai_chat":
        return this.chat(e);
      case "openai_responses":
        return this.responses(e);
      default:
        return;
    }
  }

  private merge(usage: Partial<TokenUsage> | undefined): void {
    if (usage) this.reported.usage = { ...this.reported.usage, ...usage };
  }

  private anthropic(e: Record<string, unknown>): void {
    switch (e.type) {
      case "message_start": {
        const message = RECORD(e.message) ? e.message : {};
        if (str(message.model)) this.reported.model = str(message.model);
        if (str(message.id)) this.reported.id = str(message.id);
        this.merge(mapUsage(this.format, message.usage));
        return;
      }
      case "message_delta":
        // Cumulative: each field reported replaces the last.
        this.merge(mapUsage(this.format, e.usage));
        if (RECORD(e.usage) && num(e.usage.output_tokens) !== undefined) this.final = true;
        return;
      case "content_block_delta": {
        const delta = RECORD(e.delta) ? e.delta : {};
        if (delta.type !== "signature_delta") this.deltas++;
        return;
      }
      default:
        return;
    }
  }

  private chat(e: Record<string, unknown>): void {
    if (str(e.model)) this.reported.model = str(e.model);
    if (str(e.id)) this.reported.id = str(e.id);
    const usage = mapUsage(this.format, e.usage);
    if (usage) {
      this.merge(usage);
      this.final = true;
    }
    if (Array.isArray(e.choices)) {
      for (const choice of e.choices) {
        const delta = RECORD(choice) && RECORD(choice.delta) ? choice.delta : undefined;
        if (delta && (str(delta.content) || str(delta.refusal) || Array.isArray(delta.tool_calls) || str(delta.reasoning_content)))
          this.deltas++;
      }
    }
  }

  private responses(e: Record<string, unknown>): void {
    const type = typeof e.type === "string" ? e.type : "";
    if (RECORD(e.response)) {
      const r = e.response;
      if (str(r.model)) this.reported.model = str(r.model);
      if (str(r.id)) this.reported.id = str(r.id);
      if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
        const usage = mapUsage(this.format, r.usage);
        if (usage) {
          this.merge(usage);
          this.final = true;
        }
      }
      return;
    }
    if (type.endsWith(".delta")) this.deltas++;
  }
}
