import { describe, expect, it } from "vitest";

import { OnUnavailableMemory } from "../transactions/availability";
import { BackgroundQueue } from "../transactions/background";
import { ConsumeBusyError, CustomerUnresolvedError, Pontive, PontiveAPIError, PontiveConnectionError } from "../management";
import type {
  ConsumeEntitlementRequest,
  ConsumeEntitlementResponse,
  CreateHoldRequest,
  CreateHoldResponse,
  HoldLineInput,
  SettleLineInput,
} from "../management/generated/types";
import { AI } from "./client";
import { MeteredCallRefusedError, UnmeteredCallError } from "./errors";
import type { MeteredFetchOptions } from "./options";

const principal = { sub: "user_alice", orgId: "org_acme" };
const FUTURE = () => new Date(Date.now() + 600_000).toISOString();

// --- billing, faked at the holds API -------------------------------------------------------------

type BillingCall =
  | { op: "create"; body: CreateHoldRequest }
  | { op: "settle"; holdId: string; lines: SettleLineInput[] }
  | { op: "release"; holdId: string }
  | { op: "release_by_transaction"; transactionId: string }
  | { op: "consume"; body: ConsumeEntitlementRequest };

function held(overrides: Partial<CreateHoldResponse> = {}, holdId = "hold_1"): CreateHoldResponse {
  return {
    object: "entitlement_hold",
    allowed: true,
    reason: null,
    feature: null,
    limit: null,
    hold: { hold_id: holdId, status: "held", expires_at: FUTURE(), lines: [] },
    near_limit: false,
    replayed: false,
    warnings: [],
    on_unavailable: { llm_input_tokens: "deny", llm_output_tokens: "deny" },
    ...overrides,
  };
}

function refused(reason: string, feature = "llm_input_tokens"): CreateHoldResponse {
  return {
    ...held(),
    allowed: false,
    reason,
    feature,
    hold: null,
    limit: { feature, allowance: "1000", used: "990", remaining: "10" } as unknown as CreateHoldResponse["limit"],
  };
}

interface BillingOptions {
  answer?: (body: CreateHoldRequest, n: number) => CreateHoldResponse | Error;
  /** Holds the release open until the promise resolves. */
  releaseGate?: Promise<void>;
  /** A record-only consume's answer; default: recorded. */
  consume?: (body: ConsumeEntitlementRequest, n: number) => ConsumeEntitlementResponse | Error;
}

function recorded(body: ConsumeEntitlementRequest): ConsumeEntitlementResponse {
  return {
    object: "entitlement_consumption",
    allowed: true,
    reason: null,
    value: null,
    limit: null,
    event_id: `usage_${body.transaction_id}`,
    replayed: false,
    warnings: [],
    explanation: null,
    on_unavailable: "allow",
    customer_id: "cus_acme",
  };
}

function setup(options: BillingOptions = {}) {
  const calls: BillingCall[] = [];
  let creates = 0;
  let ids = 0;
  const holds = {
    create: async (body: CreateHoldRequest) => {
      calls.push({ op: "create", body: structuredClone(body) });
      const a = (options.answer ?? (() => held()))(body, ++creates);
      if (a instanceof Error) throw a;
      return a;
    },
    settle: async (holdId: string, body: { lines?: SettleLineInput[] }) => {
      calls.push({ op: "settle", holdId, lines: structuredClone(body.lines ?? []) });
      return {} as never;
    },
    release: async (holdId: string) => {
      if (options.releaseGate) await options.releaseGate;
      calls.push({ op: "release", holdId });
      return {} as never;
    },
    releaseByTransaction: async (body: { transaction_id?: string }) => {
      calls.push({ op: "release_by_transaction", transactionId: body.transaction_id! });
      return {} as never;
    },
  };
  let consumes = 0;
  const consume = async (body: ConsumeEntitlementRequest) => {
    calls.push({ op: "consume", body: structuredClone(body) });
    const a = (options.consume ?? recorded)(body, ++consumes);
    if (a instanceof Error) throw a;
    return a;
  };
  const memory = new OnUnavailableMemory();
  const queue = new BackgroundQueue({ sleep: async () => {} });
  const warnings: string[] = [];
  const ai = new AI({ holds, consume, memory, queue, warn: (m) => warnings.push(m), sleep: async () => {}, newId: () => `llm_${++ids}` });
  const of = <K extends BillingCall["op"]>(op: K) => calls.filter((c): c is Extract<BillingCall, { op: K }> => c.op === op);
  return { ai, calls, memory, warnings, of };
}

// --- the provider, faked at fetch ----------------------------------------------------------------

interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body?: Record<string, unknown>;
}

function provider(answer: (req: Seen, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Seen = {
      url: new URL(input instanceof Request ? input.url : String(input)),
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      ...(typeof init?.body === "string" && init.body.startsWith("{") ? { body: JSON.parse(init.body) } : {}),
    };
    seen.push(req);
    return answer(req, seen.length);
  }) as typeof fetch;
  return { fetch: fetchFn, seen, calls: (path: string) => seen.filter((s) => s.url.pathname === path) };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** A server-sent event stream, cut into 7-byte chunks so events straddle reads. */
function sseText(events: Array<[string | undefined, unknown]>): string {
  return events
    .map(([event, data]) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)
    .join("");
}

function sse(text: string, headers: Record<string, string> = {}): Response {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
}

const ANTHROPIC = "https://api.anthropic.com/v1/messages";
const OPENAI_CHAT = "https://api.openai.com/v1/chat/completions";
const OPENAI_RESPONSES = "https://api.openai.com/v1/responses";
const OPENAI_EMBEDDINGS = "https://api.openai.com/v1/embeddings";

const anthropicBody = { model: "claude-opus-5-5", max_tokens: 1024, messages: [{ role: "user", content: "Hello there, Claude" }] };

const anthropicMessage = {
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5-20261101",
  content: [{ type: "text", text: "Hi" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 120, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 42 },
};

const anthropicStream = sseText([
  [
    "message_start",
    {
      type: "message_start",
      message: {
        id: "msg_02",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5-20261101",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 25, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
      },
    },
  ],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["ping", { type: "ping" }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " world" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 15 } }],
  ["message_stop", { type: "message_stop" }],
]);

const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-api-key": "sk-test", ...headers },
  body: JSON.stringify(body),
});

const lineOf = (lines: HoldLineInput[] | undefined, feature: string) => lines?.find((l) => l.feature === feature);
const PRESET: MeteredFetchOptions = { preset: "ai_credits_starter" };

// --- tests ---------------------------------------------------------------------------------------

describe("a call, not streamed", () => {
  it("holds the worst case, calls the provider, and settles the usage it reports, off the response path", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(200, anthropicMessage, { "request-id": "req_011" }));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(ANTHROPIC, post(anthropicBody));
    expect(await res.json()).toEqual(anthropicMessage);

    const [create] = of("create");
    expect(create.body).toMatchObject({
      subject: { type: "organization", id: "org_acme" },
      transaction_id: "llm_1",
      estimate_margin: "0.5",
      actor: { type: "user", id: "user_alice" },
    });
    // Input at the estimate, 19 bytes / 3; output at max_tokens; the cache lines held at one so the settle may name them.
    expect(create.body.lines).toEqual([
      {
        feature: "llm_input_tokens",
        quantity: "7",
        estimated: true,
        event_type: "llm_call",
        properties: { provider: "anthropic", model: "claude-opus-5-5", call: true },
      },
      {
        feature: "llm_cached_input_tokens",
        quantity: "1",
        estimated: true,
        event_type: "llm_call",
        properties: { provider: "anthropic", model: "claude-opus-5-5" },
      },
      {
        feature: "llm_cache_write_tokens",
        quantity: "1",
        estimated: true,
        event_type: "llm_call",
        properties: { provider: "anthropic", model: "claude-opus-5-5" },
      },
      {
        feature: "llm_output_tokens",
        quantity: "1024",
        event_type: "llm_call",
        properties: { provider: "anthropic", model: "claude-opus-5-5" },
      },
    ]);
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0].body).toEqual(anthropicBody);

    await ai.flush();
    const props = { model: "claude-opus-5-5-20261101", request_id: "req_011" };
    expect(of("settle")).toEqual([
      {
        op: "settle",
        holdId: "hold_1",
        lines: [
          { feature: "llm_input_tokens", quantity: "120", properties: { ...props, call: true } },
          { feature: "llm_cached_input_tokens", quantity: "300", properties: props },
          { feature: "llm_cache_write_tokens", quantity: "40", properties: props },
          { feature: "llm_output_tokens", quantity: "42", properties: props },
        ],
      },
    ]);
    expect(of("release")).toEqual([]);
  });

  it("settles OpenAI Chat Completions with cached input apart, and folds a token type with no feature into input", async () => {
    const { ai, of } = setup();
    const completion = {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: "gpt-6-2026-10-01",
      choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1536, cache_write_tokens: 256 } },
    };
    const p = provider(() => json(200, completion, { "x-request-id": "req_oa" }));
    const fetch = ai.forCustomer("cus_1").fetch({ feature: { input: "in", output: "out", cachedInput: "cached" }, fetch: p.fetch });

    await fetch(OPENAI_CHAT, post({ model: "gpt-6", messages: [{ role: "user", content: "hi" }] }));
    await ai.flush();

    const [create] = of("create");
    expect(create.body.customer_id).toBe("cus_1");
    // No maximum in the request: the default 4096.
    expect(lineOf(create.body.lines, "out")?.quantity).toBe("4096");
    const props = { model: "gpt-6-2026-10-01", request_id: "req_oa" };
    expect(of("settle")[0].lines).toEqual([
      // 2000 − 1536 cached; the 256 cache writes have no feature, so they are input.
      { feature: "in", quantity: "464", properties: { ...props, call: true } },
      { feature: "cached", quantity: "1536", properties: props },
      { feature: "out", quantity: "30", properties: props },
    ]);
  });

  it("holds and settles embeddings without an output line", async () => {
    const { ai, of } = setup();
    const p = provider(() =>
      json(200, { object: "list", data: [], model: "text-embedding-4", usage: { prompt_tokens: 9, total_tokens: 9 } }),
    );
    const fetch = ai.fromToken(principal).fetch({ feature: "llm_tokens", fetch: p.fetch });

    await fetch(OPENAI_EMBEDDINGS, post({ model: "text-embedding-4", input: [[1, 2, 3, 4, 5], "seven bytes"] }));
    await ai.flush();

    // Token ids are exact; 11 bytes of text are 4 tokens, estimated.
    expect(of("create")[0].body.lines).toEqual([
      {
        feature: "llm_tokens",
        quantity: "9",
        estimated: true,
        event_type: "llm_call",
        properties: { provider: "openai", model: "text-embedding-4", call: true },
      },
    ]);
    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_tokens", quantity: "9", properties: { model: "text-embedding-4", call: true } },
    ]);
  });

  it("holds and settles one call on a requests feature", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(200, anthropicMessage));
    const fetch = ai.fromToken(principal).fetch({ preset: "ai_credits_starter", feature: { requests: "ai_requests" }, fetch: p.fetch });

    await fetch(ANTHROPIC, post(anthropicBody));
    await ai.flush();

    expect(lineOf(of("create")[0].body.lines, "ai_requests")).toMatchObject({ quantity: "1", event_type: "llm_call" });
    expect(of("settle")[0].lines.find((l) => l.feature === "ai_requests")?.quantity).toBe("1");
  });

  it("settles the held amounts, estimated, when the answer reports no usage", async () => {
    const { ai, of } = setup();
    const p = provider(() => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }));
    const fetch = ai.fromToken(principal).fetch({ feature: { input: "in", output: "out" }, fetch: p.fetch });

    await fetch(ANTHROPIC, post(anthropicBody));
    await ai.flush();

    expect(of("settle")[0].lines).toEqual([
      { feature: "in", quantity: "7", properties: { model: "claude-opus-5-5", estimated: true, call: true } },
      { feature: "out", quantity: "1024", properties: { model: "claude-opus-5-5", estimated: true } },
    ]);
  });

  it("puts the caller's properties on every line, and keeps the call's model", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(200, anthropicMessage));
    const fetch = ai
      .fromToken(principal)
      .fetch({ ...PRESET, properties: { provider: "bedrock", model: "x", feature_area: "chat", call: false }, fetch: p.fetch });

    await fetch(ANTHROPIC, post(anthropicBody));
    const [first, ...rest] = of("create")[0].body.lines!;
    expect(first.properties).toEqual({ provider: "bedrock", model: "claude-opus-5-5", feature_area: "chat", call: true });
    for (const line of rest) expect(line.properties).toEqual({ provider: "bedrock", model: "claude-opus-5-5", feature_area: "chat" });
  });
});

describe("a streamed call", () => {
  it("passes an Anthropic stream through untouched and settles from message_start and the last message_delta", async () => {
    const { ai, of } = setup();
    const p = provider(() => sse(anthropicStream, { "request-id": "req_s" }));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(ANTHROPIC, post({ ...anthropicBody, stream: true }));
    expect(of("settle")).toEqual([]); // nothing settles before the stream ends
    expect(await res.text()).toBe(anthropicStream);
    await ai.flush();

    const props = { model: "claude-opus-5-5-20261101", request_id: "req_s" };
    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_input_tokens", quantity: "25", properties: { ...props, call: true } },
      { feature: "llm_output_tokens", quantity: "15", properties: props },
    ]);
  });

  it("asks OpenAI Chat Completions for its usage chunk, and settles from it", async () => {
    const { ai, of } = setup();
    const text = sseText([
      [
        undefined,
        {
          id: "chatcmpl-9",
          object: "chat.completion.chunk",
          model: "gpt-6",
          choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
        },
      ],
      [undefined, { id: "chatcmpl-9", object: "chat.completion.chunk", model: "gpt-6", choices: [{ index: 0, delta: { content: "Hi" } }] }],
      [
        undefined,
        { id: "chatcmpl-9", object: "chat.completion.chunk", model: "gpt-6", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ],
      [
        undefined,
        {
          id: "chatcmpl-9",
          object: "chat.completion.chunk",
          model: "gpt-6",
          choices: [],
          usage: { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 0 } },
        },
      ],
      [undefined, "[DONE]"],
    ]);
    const p = provider(() => sse(text));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(
      OPENAI_CHAT,
      post({ model: "gpt-6", stream: true, max_completion_tokens: 200, messages: [{ role: "user", content: "hi" }] }),
    );
    expect(p.seen[0].body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(p.seen[0].headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe(text);
    await ai.flush();

    expect(lineOf(of("create")[0].body.lines, "llm_output_tokens")?.quantity).toBe("200");
    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_input_tokens", quantity: "50", properties: { model: "gpt-6", request_id: "chatcmpl-9", call: true } },
      { feature: "llm_output_tokens", quantity: "7", properties: { model: "gpt-6", request_id: "chatcmpl-9" } },
    ]);
  });

  it("keeps a caller's include_usage: false, and settles the estimate and the deltas", async () => {
    const { ai, of } = setup();
    const text = sseText([
      [undefined, { id: "c", object: "chat.completion.chunk", model: "gpt-6", choices: [{ index: 0, delta: { content: "a" } }] }],
      [undefined, { id: "c", object: "chat.completion.chunk", model: "gpt-6", choices: [{ index: 0, delta: { content: "b" } }] }],
      [undefined, "[DONE]"],
    ]);
    const p = provider(() => sse(text));
    const fetch = ai.fromToken(principal).fetch({ feature: { input: "in", output: "out" }, fetch: p.fetch });

    const body = {
      model: "gpt-6",
      stream: true,
      stream_options: { include_usage: false },
      messages: [{ role: "user", content: "123456" }],
    };
    const res = await fetch(OPENAI_CHAT, post(body));
    expect(p.seen[0].body).toEqual(body);
    await res.text();
    await ai.flush();

    expect(of("settle")[0].lines).toEqual([
      { feature: "in", quantity: "2", properties: { model: "gpt-6", request_id: "c", estimated: true, call: true } },
      { feature: "out", quantity: "2", properties: { model: "gpt-6", request_id: "c", estimated: true } },
    ]);
  });

  it("settles an OpenAI Responses stream from response.completed, reasoning in the output", async () => {
    const { ai, of } = setup();
    const text = sseText([
      ["response.created", { type: "response.created", response: { id: "resp_1", model: "gpt-6", usage: null } }],
      ["response.output_text.delta", { type: "response.output_text.delta", delta: "Hi" }],
      [
        "response.completed",
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            model: "gpt-6-2026-10-01",
            usage: {
              input_tokens: 300,
              input_tokens_details: { cached_tokens: 100, cache_write_tokens: 50 },
              output_tokens: 80,
              output_tokens_details: { reasoning_tokens: 60 },
            },
          },
        },
      ],
    ]);
    const p = provider(() => sse(text));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(OPENAI_RESPONSES, post({ model: "gpt-6", stream: true, max_output_tokens: 500, input: "hello" }));
    expect(p.seen[0].body).not.toHaveProperty("stream_options");
    expect(await res.text()).toBe(text);
    await ai.flush();

    const props = { model: "gpt-6-2026-10-01", request_id: "resp_1" };
    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_input_tokens", quantity: "150", properties: { ...props, call: true } },
      { feature: "llm_cached_input_tokens", quantity: "100", properties: props },
      { feature: "llm_cache_write_tokens", quantity: "50", properties: props },
      { feature: "llm_output_tokens", quantity: "80", properties: props },
    ]);
  });

  it("settles a stream the caller cancels from the usage reported, and the deltas received, estimated", async () => {
    const { ai, of } = setup();
    const p = provider(() => sse(anthropicStream));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(ANTHROPIC, post({ ...anthropicBody, stream: true }));
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("Hello")) seen += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    await ai.flush();

    // Input as message_start reported it; output, one delta received, above the 1 reported.
    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_input_tokens", quantity: "25", properties: { model: "claude-opus-5-5-20261101", request_id: "msg_02", call: true } },
      { feature: "llm_output_tokens", quantity: "1", properties: { model: "claude-opus-5-5-20261101", request_id: "msg_02" } },
    ]);
  });

  it("settles the input estimate and the deltas when an OpenAI stream fails before its usage chunk", async () => {
    const { ai, of } = setup();
    const chunk = (content: string) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "gpt-6", choices: [{ index: 0, delta: { content } }] })}\n\n`;
    const p = provider(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pulls: 0,
            pull(c) {
              // The connection drops after three deltas.
              if (this.pulls++ === 0) c.enqueue(new TextEncoder().encode(chunk("a") + chunk("b") + chunk("c")));
              else c.error(new TypeError("terminated"));
            },
          } as UnderlyingDefaultSource<Uint8Array> & { pulls: number }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const res = await fetch(OPENAI_CHAT, post({ model: "gpt-6", stream: true, messages: [{ role: "user", content: "123456789" }] }));
    await expect(res.text()).rejects.toThrow("terminated");
    await ai.flush();

    expect(of("settle")[0].lines).toEqual([
      { feature: "llm_input_tokens", quantity: "3", properties: { model: "gpt-6", request_id: "c", estimated: true, call: true } },
      { feature: "llm_output_tokens", quantity: "3", properties: { model: "gpt-6", request_id: "c", estimated: true } },
    ]);
  });
});

describe("counting near the limit", () => {
  const countAnswer = (n: number) => json(200, { input_tokens: n });

  it("does not count far from the limit", async () => {
    const { ai } = setup();
    const p = provider(() => json(200, anthropicMessage));
    await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    expect(p.calls("/v1/messages/count_tokens")).toHaveLength(0);
  });

  it("counts on near_limit with the call's headers, then re-holds the exact count in place", async () => {
    const { ai, of } = setup({ answer: (_, n) => held({ near_limit: n === 1 }) });
    const p = provider((req) => (req.url.pathname.endsWith("/count_tokens") ? countAnswer(11) : json(200, anthropicMessage)));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const body = {
      ...anthropicBody,
      temperature: 0.2,
      metadata: { user_id: "u" },
      system: "Be brief",
      tools: [{ name: "t", input_schema: {} }],
    };
    await fetch(ANTHROPIC, post(body, { "anthropic-version": "2023-06-01", "anthropic-beta": "b1" }));

    const [count] = p.calls("/v1/messages/count_tokens");
    expect(count.headers.get("x-api-key")).toBe("sk-test");
    expect(count.headers.get("anthropic-beta")).toBe("b1");
    // Only the fields the count endpoint takes.
    expect(count.body).toEqual({ model: body.model, messages: body.messages, system: body.system, tools: body.tools });

    const creates = of("create");
    expect(creates).toHaveLength(2);
    expect(creates[1].body.transaction_id).toBe(creates[0].body.transaction_id);
    expect(lineOf(creates[1].body.lines, "llm_input_tokens")).toEqual({
      feature: "llm_input_tokens",
      quantity: "11",
      event_type: "llm_call",
      properties: { provider: "anthropic", model: "claude-opus-5-5", call: true },
    });
    expect(p.calls("/v1/messages")).toHaveLength(1);
  });

  it("refuses, releasing the first hold, when the exact count's re-hold is refused", async () => {
    const { ai, of } = setup({ answer: (_, n) => (n === 1 ? held({ near_limit: true }) : refused("balance_exhausted")) });
    const p = provider((req) => (req.url.pathname.endsWith("/count_tokens") ? countAnswer(40) : json(200, anthropicMessage)));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const err = await fetch(ANTHROPIC, post(anthropicBody)).catch((e) => e);
    expect(err).toBeInstanceOf(MeteredCallRefusedError);
    expect(err.reason).toBe("balance_exhausted");
    expect(err.transactionId).toBe("llm_1");
    expect(p.calls("/v1/messages")).toHaveLength(0);
    await ai.flush();
    expect(of("release")).toEqual([{ op: "release", holdId: "hold_1" }]);
  });

  it("counts a refusal for an amount, and holds again when the count is lower", async () => {
    const { ai, of } = setup({ answer: (_, n) => (n === 1 ? refused("allowance_exhausted") : held()) });
    const p = provider((req) => (req.url.pathname.endsWith("/count_tokens") ? countAnswer(3) : json(200, anthropicMessage)));
    const res = await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));

    expect(res.status).toBe(200);
    expect(of("create").map((c) => lineOf(c.body.lines, "llm_input_tokens")?.quantity)).toEqual(["7", "3"]);
  });

  it("does not hold again when the count is not below the refused estimate, and never calls the provider", async () => {
    const { ai, of } = setup({ answer: () => refused("allowance_exhausted") });
    const p = provider((req) => (req.url.pathname.endsWith("/count_tokens") ? countAnswer(7) : json(200, anthropicMessage)));

    const err = await ai
      .fromToken(principal)
      .fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody))
      .catch((e) => e);
    expect(err).toBeInstanceOf(MeteredCallRefusedError);
    expect(err.limit).toMatchObject({ allowance: "1000" });
    expect(of("create")).toHaveLength(1);
    expect(p.calls("/v1/messages")).toHaveLength(0);
  });

  it("does not count a refusal that is not for an amount, nor with countTokens: never", async () => {
    for (const [reason, countTokens] of [
      ["not_entitled", undefined],
      ["balance_exhausted", "never"],
    ] as const) {
      const { ai } = setup({ answer: () => refused(reason) });
      const p = provider(() => countAnswer(1));
      const err = await ai
        .fromToken(principal)
        .fetch({ ...PRESET, countTokens, fetch: p.fetch })(ANTHROPIC, post(anthropicBody))
        .catch((e) => e);
      expect(err).toBeInstanceOf(MeteredCallRefusedError);
      expect(p.seen).toHaveLength(0);
    }
  });

  it("counts before every hold with countTokens: always", async () => {
    const { ai, of } = setup();
    const p = provider((req) =>
      req.url.pathname.endsWith("/input_tokens") ? json(200, { object: "response.input_tokens", input_tokens: 5 }) : json(200, {}),
    );
    await ai.fromToken(principal).fetch({ ...PRESET, countTokens: "always", fetch: p.fetch })(
      OPENAI_RESPONSES,
      post({ model: "gpt-6", input: "hello", max_output_tokens: 10, store: false, stream: false }),
    );

    expect(p.calls("/v1/responses/input_tokens")[0].body).toEqual({ model: "gpt-6", input: "hello" });
    const lines = of("create")[0].body.lines;
    expect(lineOf(lines, "llm_input_tokens")).not.toHaveProperty("estimated");
    expect(lineOf(lines, "llm_input_tokens")?.quantity).toBe("5");
  });

  it("never sends a request the count endpoint cannot take: the estimate stands", async () => {
    const { ai, of } = setup({ answer: () => held({ near_limit: true }) });
    const p = provider(() => json(200, anthropicMessage));
    const image = { type: "image", source: { type: "url", url: "https://example.com/a.png" } };
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, estimatePartTokens: 1000, fetch: p.fetch });

    await fetch(
      ANTHROPIC,
      post({ ...anthropicBody, messages: [{ role: "user", content: [image, { type: "text", text: "what is it" }] }] }),
    );
    await fetch(ANTHROPIC, post({ ...anthropicBody, tools: [{ type: "web_search_20260318", name: "web_search" }] }));
    await fetch(OPENAI_CHAT, post({ model: "gpt-6", messages: [] }));

    expect(p.seen.map((s) => s.url.pathname)).toEqual(["/v1/messages", "/v1/messages", "/v1/chat/completions"]);
    // 10 bytes of text, and one image part.
    expect(lineOf(of("create")[0].body.lines, "llm_input_tokens")?.quantity).toBe("1004");
  });

  it("remembers a count endpoint that answered 404, per base URL", async () => {
    const { ai, of } = setup({ answer: () => held({ near_limit: true }) });
    const p = provider((req) =>
      req.url.pathname.endsWith("/count_tokens") ? json(404, { error: "not found" }) : json(200, anthropicMessage),
    );
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    await fetch("https://gateway.example.com/anthropic/v1/messages", post(anthropicBody));
    await fetch("https://gateway.example.com/anthropic/v1/messages", post({ ...anthropicBody, max_tokens: 5 }));
    await fetch(ANTHROPIC, post(anthropicBody));

    expect(p.seen.map((s) => `${s.url.host}${s.url.pathname}`)).toEqual([
      "gateway.example.com/anthropic/v1/messages/count_tokens",
      "gateway.example.com/anthropic/v1/messages",
      "gateway.example.com/anthropic/v1/messages",
      "api.anthropic.com/v1/messages/count_tokens",
      "api.anthropic.com/v1/messages",
    ]);
    // The estimate stood: one hold per call.
    expect(of("create")).toHaveLength(3);
  });

  it("keeps the estimate when the count fails", async () => {
    const { ai, of } = setup({ answer: () => held({ near_limit: true }) });
    const p = provider((req) =>
      req.url.pathname.endsWith("/count_tokens") ? json(429, { error: "rate_limited" }) : json(200, anthropicMessage),
    );
    const res = await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    expect(res.status).toBe(200);
    expect(of("create")).toHaveLength(1);
  });
});

describe("failures and retries", () => {
  it("releases the hold on a non-2xx answer, and hands the answer back", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(500, { type: "error", error: { type: "api_error" } }));
    const res = await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    expect(res.status).toBe(500);
    await ai.flush();
    expect(of("release")).toEqual([{ op: "release", holdId: "hold_1" }]);
    expect(of("settle")).toEqual([]);
  });

  it("releases the hold on a network failure, and rethrows it", async () => {
    const { ai, of } = setup();
    const p = provider(() => {
      throw new TypeError("fetch failed");
    });
    await expect(ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody))).rejects.toThrow(
      "fetch failed",
    );
    await ai.flush();
    expect(of("release")).toEqual([{ op: "release", holdId: "hold_1" }]);
  });

  it("holds once per attempt under the call's transaction id: a 529 then a 200 is one release and one settle", async () => {
    const { ai, of } = setup({ answer: (_, n) => held({}, `hold_${n}`) });
    const p = provider((_, n) =>
      n === 1 ? json(529, { type: "error", error: { type: "overloaded_error" } }) : json(200, anthropicMessage),
    );
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    expect((await fetch(ANTHROPIC, post(anthropicBody, { "x-stainless-retry-count": "0" }))).status).toBe(529);
    await ai.flush(); // the SDK's backoff: the release lands
    expect((await fetch(ANTHROPIC, post(anthropicBody, { "x-stainless-retry-count": "1" }))).status).toBe(200);
    await ai.flush();

    expect(of("create").map((c) => c.body.transaction_id)).toEqual(["llm_1", "llm_1"]);
    expect(of("release")).toEqual([{ op: "release", holdId: "hold_1" }]);
    expect(of("settle").map((s) => s.holdId)).toEqual(["hold_2"]);
  });

  it("gives a retry its own id while the failed attempt's release is still on its way", async () => {
    let open!: () => void;
    const { ai, of } = setup({ releaseGate: new Promise<void>((r) => (open = r)), answer: (_, n) => held({}, `hold_${n}`) });
    const p = provider((_, n) => (n === 1 ? json(503, {}) : json(200, anthropicMessage)));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    await fetch(ANTHROPIC, post(anthropicBody));
    await fetch(ANTHROPIC, post(anthropicBody, { "x-stainless-retry-count": "1" }));
    open();
    await ai.flush();

    expect(of("create").map((c) => c.body.transaction_id)).toEqual(["llm_1", "llm_1-r1"]);
  });

  it("answers an SDK's retry of a refused call with the same error, without asking billing again", async () => {
    const { ai, of } = setup({ answer: () => refused("not_entitled") });
    const p = provider(() => json(200, anthropicMessage));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });

    const first = await fetch(ANTHROPIC, post(anthropicBody)).catch((e) => e);
    const retry = await fetch(ANTHROPIC, post(anthropicBody, { "x-stainless-retry-count": "1" })).catch((e) => e);
    expect(retry).toBe(first);
    expect(of("create")).toHaveLength(1);
    // A new call, not a retry, asks again.
    await fetch(ANTHROPIC, post(anthropicBody)).catch(() => {});
    expect(of("create")).toHaveLength(2);
  });

  it("finds the refusal in the cause chain an SDK wraps it in", async () => {
    const { ai } = setup({ answer: () => refused("balance_exhausted") });
    const err = await ai
      .fromToken(principal)
      .fetch({ ...PRESET, fetch: provider(() => json(200, {})).fetch })(ANTHROPIC, post(anthropicBody))
      .catch((e) => e);
    const wrapped = new Error("Connection error.", { cause: err });
    expect(MeteredCallRefusedError.from(wrapped)).toBe(err);
    expect(MeteredCallRefusedError.from(new Error("other"))).toBeUndefined();
    expect(err.message).toContain("the balance for llm_input_tokens is used up");
  });

  it("numbers a fetch's calls under a transactionId string", async () => {
    const { ai, of } = setup();
    const fetch = ai
      .fromToken(principal)
      .fetch({ ...PRESET, transactionId: "req_42", fetch: provider(() => json(200, anthropicMessage)).fetch });
    await fetch(ANTHROPIC, post(anthropicBody));
    await fetch(ANTHROPIC, post({ ...anthropicBody, max_tokens: 9 }));
    expect(of("create").map((c) => c.body.transaction_id)).toEqual(["req_42", "req_42.2"]);
  });
});

describe("billing not answering", () => {
  it("goes ahead when every feature was last seen allow, and records the usage by record-only consumes once billing answers", async () => {
    const { ai, of, memory, calls } = setup({ answer: () => new PontiveConnectionError("billing down") });
    const payer = { organizationId: "org_acme" };
    for (const f of ["llm_input_tokens", "llm_cached_input_tokens", "llm_cache_write_tokens", "llm_output_tokens"])
      memory.remember(payer, f, "allow");
    const p = provider(() => json(200, anthropicMessage, { "request-id": "req_011" }));

    const res = await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    expect(res.status).toBe(200);
    await ai.flush();

    // No hold made again and no settle: one record-only consume per line, under the settle's own ids.
    expect(of("create")).toHaveLength(1);
    expect(of("settle")).toEqual([]);
    const held = { provider: "anthropic", model: "claude-opus-5-5" };
    const settled = { model: "claude-opus-5-5-20261101", request_id: "req_011" };
    const record = (n: number, feature: string, quantity: string, properties: Record<string, unknown>) => ({
      op: "consume",
      body: {
        subject: { type: "organization", id: "org_acme" },
        feature,
        quantity,
        transaction_id: `llm_1:${n}`,
        event_type: "llm_call",
        properties,
        actor: { type: "user", id: "user_alice" },
        record_only: true,
      },
    });
    expect(calls.filter((c) => c.op === "consume")).toEqual([
      // Held line 1's properties under the settle's, its call marker included.
      record(1, "llm_input_tokens", "120", { ...held, ...settled, call: true }),
      record(2, "llm_cached_input_tokens", "300", { ...held, ...settled }),
      record(3, "llm_cache_write_tokens", "40", { ...held, ...settled }),
      record(4, "llm_output_tokens", "42", { ...held, ...settled }),
    ]);
    // Then any hold the lost answer left is released, so it never expires at its estimate.
    expect(calls.at(-1)).toEqual({ op: "release_by_transaction", transactionId: "llm_1" });
  });

  it("numbers each late line by the held line a settle would record it over", async () => {
    const { ai, calls, memory } = setup({ answer: () => new PontiveConnectionError("billing down") });
    for (const f of ["in", "out"]) memory.remember({ customerId: "cus_1" }, f, "allow");
    // No input reported: held line 1 records nothing, and the output line, held line 2, carries the marker.
    const p = provider(() => json(200, { ...anthropicMessage, usage: { input_tokens: 0, output_tokens: 42 } }));

    await ai.forCustomer("cus_1").fetch({ feature: { input: "in", output: "out" }, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    await ai.flush();

    const bodies = calls.filter((c) => c.op === "consume").map((c) => (c as unknown as { body: Record<string, unknown> }).body);
    expect(bodies).toEqual([
      {
        customer_id: "cus_1",
        feature: "out",
        quantity: "42",
        transaction_id: "llm_1:2",
        event_type: "llm_call",
        properties: { provider: "anthropic", model: "claude-opus-5-5-20261101", request_id: "msg_01", call: true },
        record_only: true,
      },
    ]);
  });

  it("records the other lines when billing refuses one, retries what it did not answer, and reports the refusal", async () => {
    const reported: unknown[] = [];
    const { ai, calls, memory } = setup({
      answer: () => new PontiveConnectionError("billing down"),
      consume: (body, n) => {
        if (n === 1) return new PontiveAPIError(503, new Headers(), { error: { code: "service_unavailable" } });
        if (body.transaction_id === "llm_1:2")
          return new PontiveAPIError(422, new Headers(), { error: { code: "schema_mismatch", message: "no" } });
        return recorded(body);
      },
    });
    for (const f of ["in", "out"]) memory.remember({ customerId: "cus_1" }, f, "allow");
    const p = provider(() => json(200, { ...anthropicMessage, usage: { input_tokens: 10, output_tokens: 42 } }));

    await ai
      .forCustomer("cus_1")
      .fetch({ feature: { input: "in", output: "out" }, onSettleError: (err, call) => reported.push([err, call]), fetch: p.fetch })(
        ANTHROPIC,
        post(anthropicBody),
      );
    await ai.flush();

    const ids = calls.filter((c) => c.op === "consume").map((c) => (c as { body: { transaction_id: string } }).body.transaction_id);
    // Line 1 asked again after the 503, line 2 refused and not asked again.
    expect(ids).toEqual(["llm_1:1", "llm_1:1", "llm_1:2"]);
    // A line not recorded leaves any hold to expire at its held amounts: no release.
    expect(calls.some((c) => c.op === "release_by_transaction")).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject([{ code: "schema_mismatch" }, { kind: "record_only", transactionId: "llm_1" }]);
  });

  it("refuses when a feature's on_unavailable does not allow it, and releases what may have landed", async () => {
    const { ai, of } = setup({ answer: () => new PontiveAPIError(503, new Headers(), { error: { code: "internal_error" } }) });
    const p = provider(() => json(200, anthropicMessage));

    await expect(ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody))).rejects.toBeInstanceOf(
      PontiveAPIError,
    );
    expect(p.seen).toHaveLength(0);
    await ai.flush();
    expect(of("release_by_transaction")).toEqual([{ op: "release_by_transaction", transactionId: "llm_1" }]);
  });

  it("asks again on consume_busy until the deadline", async () => {
    const busy = () =>
      new ConsumeBusyError(429, new Headers({ "retry-after": "0" }), {
        error: { type: "rate_limit_error", code: "consume_busy", message: "busy" },
      });
    const { ai, of } = setup({ answer: (_, n) => (n < 3 ? busy() : held()) });
    const res = await ai.fromToken(principal).fetch({ ...PRESET, fetch: provider(() => json(200, anthropicMessage)).fetch })(
      ANTHROPIC,
      post(anthropicBody),
    );
    expect(res.status).toBe(200);
    expect(of("create")).toHaveLength(3);
  });
});

describe("what is not metered", () => {
  it("passes other paths and methods through", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(200, {}));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, strict: true, fetch: p.fetch });

    await fetch("https://api.openai.com/v1/models");
    await fetch("https://api.openai.com/v1/files", { method: "POST", body: "x" });
    await fetch("https://api.openai.com/v1/threads/thread_1/messages", post({ role: "user", content: "hi" }));
    await fetch("https://api.anthropic.com/v1/messages/count_tokens", post(anthropicBody));
    expect(p.seen).toHaveLength(4);
    expect(of("create")).toHaveLength(0);
  });

  it("sends a request it cannot read unmetered, warning once; strict refuses it", async () => {
    const { ai, of, warnings } = setup();
    const p = provider(() => json(200, {}));
    const streamed = () => ({ method: "POST", body: new ReadableStream(), duplex: "half" }) as RequestInit;

    const loose = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });
    await loose(ANTHROPIC, streamed());
    await loose(ANTHROPIC, streamed());
    expect(warnings).toEqual([expect.stringContaining("sent unmetered: the request body is not readable")]);

    const strict = ai.fromToken(principal).fetch({ ...PRESET, strict: true, fetch: p.fetch });
    const err = await strict(ANTHROPIC, streamed()).catch((e) => e);
    expect(err).toBeInstanceOf(UnmeteredCallError);
    expect(await strict(ANTHROPIC, post({ messages: [] })).catch((e) => e)).toBeInstanceOf(UnmeteredCallError);
    expect(p.seen).toHaveLength(2);
    expect(of("create")).toHaveLength(0);
  });

  it("reads a Request's body, and sends it unchanged", async () => {
    const { ai, of } = setup();
    const p = provider(() => json(200, anthropicMessage));
    const fetch = ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch });
    await fetch(new Request(ANTHROPIC, post(anthropicBody)));
    expect(of("create")).toHaveLength(1);
  });
});

describe("bindings", () => {
  it("needs a payer: a token with no organization and no customerId is customer_unresolved", async () => {
    const { ai } = setup();
    const p = provider(() => json(200, anthropicMessage));
    await expect(
      ai.fromToken({ sub: "agt_1" }).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody)),
    ).rejects.toBeInstanceOf(CustomerUnresolvedError);
    expect(p.seen).toHaveLength(0);
  });

  it("needs a feature or a preset", () => {
    const { ai } = setup();
    expect(() => ai.fromToken(principal).fetch({})).toThrow("needs a feature or a preset");
  });

  it("attributes a delegated agent's call to the agent, on behalf of the user", async () => {
    const { ai, of } = setup();
    const fetch = ai
      .fromToken({ sub: "user_alice", orgId: "org_acme", actor: { sub: "agt_research", agentInstance: "pod-1" } })
      .fetch({ ...PRESET, fetch: provider(() => json(200, anthropicMessage)).fetch });
    await fetch(ANTHROPIC, post(anthropicBody));
    expect(of("create")[0].body).toMatchObject({
      actor: { type: "agent", id: "agt_research", instance: "pod-1" },
      on_behalf_of: { type: "user", id: "user_alice" },
    });
  });

  it("holds through the management client's billing.entitlements.holds", async () => {
    const seen: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const pontive = new Pontive({
      secretKey: "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345",
      env: {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({
          method: init?.method ?? "GET",
          url: String(input),
          ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
        });
        return String(input).endsWith("/settle") ? json(200, { object: "hold" }) : json(200, held());
      }) as typeof fetch,
    });
    const p = provider(() => json(200, anthropicMessage));
    await pontive.ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    await pontive.ai.flush();

    expect(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual([
      "POST /v1/entitlements/holds",
      "POST /v1/entitlements/holds/hold_1/settle",
    ]);
    expect(seen[0].body).toMatchObject({ subject: { type: "organization", id: "org_acme" }, estimate_margin: "0.5" });
  });
});

describe("a catalog rendered with a key prefix", () => {
  const settleAndHold = async (options: MeteredFetchOptions) => {
    const { ai, of } = setup();
    const p = provider(() => json(200, anthropicMessage));
    await ai.fromToken(principal).fetch({ ...options, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    await ai.flush();
    return { lines: of("create")[0].body.lines!, settled: of("settle")[0].lines };
  };

  it("puts the prefix before the event type and the preset's features, as billing joins them, with or without a trailing _", async () => {
    for (const keyPrefix of ["acme", "acme_"]) {
      const { lines, settled } = await settleAndHold({ preset: "ai_credits_starter", keyPrefix });
      expect(lines.map((l) => [l.feature, l.event_type])).toEqual([
        ["acme_llm_input_tokens", "acme_llm_call"],
        ["acme_llm_cached_input_tokens", "acme_llm_call"],
        ["acme_llm_cache_write_tokens", "acme_llm_call"],
        ["acme_llm_output_tokens", "acme_llm_call"],
      ]);
      expect(settled.map((l) => l.feature)).toEqual([
        "acme_llm_input_tokens",
        "acme_llm_cached_input_tokens",
        "acme_llm_cache_write_tokens",
        "acme_llm_output_tokens",
      ]);
    }
  });

  it("drops one trailing _ only, as billing does", async () => {
    const { lines } = await settleAndHold({ preset: "ai_credits_starter", keyPrefix: "acme__" });
    expect(lines[0]).toMatchObject({ feature: "acme__llm_input_tokens", event_type: "acme__llm_call" });
  });

  it("uses keys given in feature as given, beside the preset's prefixed ones", async () => {
    const { lines } = await settleAndHold({
      preset: "ai_credits_starter",
      keyPrefix: "acme",
      feature: { output: "custom_output", requests: "acme_ai_requests" },
    });
    expect(lines.map((l) => [l.feature, l.event_type])).toEqual([
      ["acme_llm_input_tokens", "acme_llm_call"],
      ["acme_llm_cached_input_tokens", "acme_llm_call"],
      ["acme_llm_cache_write_tokens", "acme_llm_call"],
      ["custom_output", "acme_llm_call"],
      ["acme_ai_requests", "acme_llm_call"],
    ]);
    const { lines: own } = await settleAndHold({ feature: "tokens", keyPrefix: "acme" });
    expect(own.map((l) => [l.feature, l.event_type])).toEqual([
      ["tokens", "acme_llm_call"],
      ["tokens", "acme_llm_call"],
    ]);
  });

  it("changes nothing for an empty prefix", async () => {
    const { lines } = await settleAndHold({ preset: "ai_credits_starter", keyPrefix: "" });
    expect(lines[0]).toMatchObject({ feature: "llm_input_tokens", event_type: "llm_call" });
  });

  it("refuses a prefix billing would not render", () => {
    const { ai } = setup();
    for (const keyPrefix of ["Acme", "1acme", "_acme", "abcdefghijklmnopq", "ac-me"]) {
      expect(() => ai.fromToken(principal).fetch({ preset: "ai_credits_starter", keyPrefix })).toThrow("keyPrefix must be empty");
    }
  });
});

describe("the call marker", () => {
  const marker = (lines: Array<{ properties?: unknown }>) => lines.map((l) => (l.properties as Record<string, unknown> | undefined)?.call);
  const message = (usage: Record<string, number>) => json(200, { ...anthropicMessage, usage });

  it("is on hold line 1 alone, and on the first settle line", async () => {
    const { ai, of } = setup();
    await ai.fromToken(principal).fetch({ ...PRESET, fetch: provider(() => json(200, anthropicMessage)).fetch })(
      ANTHROPIC,
      post(anthropicBody),
    );
    await ai.flush();
    expect(marker(of("create")[0].body.lines!)).toEqual([true, undefined, undefined, undefined]);
    expect(marker(of("settle")[0].lines)).toEqual([true, undefined, undefined, undefined]);
  });

  it("moves to the next line recorded when the input is 0", async () => {
    const { ai, of } = setup();
    const p = provider(() => message({ input_tokens: 0, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 10 }));
    await ai.fromToken(principal).fetch({ ...PRESET, fetch: p.fetch })(ANTHROPIC, post(anthropicBody));
    await ai.flush();
    const lines = of("settle")[0].lines;
    expect(lines.map((l) => [l.feature, l.quantity])).toEqual([
      ["llm_cached_input_tokens", "500"],
      ["llm_output_tokens", "10"],
    ]);
    expect(marker(lines)).toEqual([true, undefined]);
  });

  it("is on the line that records over held line 1 when the input is 0 and a later line has its feature, and on no other", async () => {
    const { ai, of } = setup();
    const p = provider(() => message({ input_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 3 }));
    await ai.fromToken(principal).fetch({ feature: { input: "tokens", cachedInput: "cached", output: "tokens" }, fetch: p.fetch })(
      ANTHROPIC,
      post(anthropicBody),
    );
    await ai.flush();
    // Billing gives the tokens line held line 1, the first of its feature, whose properties carry the marker:
    // marking the cached line too would record two calls.
    const lines = of("settle")[0].lines;
    expect(lines.map((l) => [l.feature, l.quantity])).toEqual([
      ["cached", "5"],
      ["tokens", "3"],
    ]);
    expect(marker(lines)).toEqual([undefined, true]);
  });

  it("is recorded on exactly one event, as billing matches settle lines to held lines, whatever the features and usage", async () => {
    /** billing's settle: each line takes the first held line of its feature not yet taken, its properties over the held line's; a zero line records nothing. */
    const recorded = (held: HoldLineInput[], settled: SettleLineInput[]) => {
      const taken = held.map(() => false);
      return settled.flatMap((line) => {
        const n = held.findIndex((h, i) => !taken[i] && h.feature === line.feature);
        expect(n).toBeGreaterThanOrEqual(0);
        taken[n] = true;
        if (Number(line.quantity) === 0) return [];
        return [{ ...(held[n].properties as object), ...(line.properties as object) } as Record<string, unknown>];
      });
    };
    const configs: MeteredFetchOptions[] = [
      PRESET,
      { feature: "t" },
      { feature: { input: "t", cachedInput: "c", output: "t" } },
      { feature: { input: "t", cachedInput: "t", cacheWrite: "w", output: "o" } },
      { feature: { input: "i", cachedInput: "c", cacheWrite: "c", output: "i", requests: "r" } },
      { feature: { output: "o", cachedInput: "o" } },
    ];
    const usages = [
      { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 3 },
      { input_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 3 },
      { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 4, output_tokens: 0 },
      { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 7 },
      { input_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
    ];
    for (const config of configs) {
      for (const usage of usages) {
        const { ai, of } = setup();
        await ai.fromToken(principal).fetch({ ...config, fetch: provider(() => message(usage)).fetch })(ANTHROPIC, post(anthropicBody));
        await ai.flush();
        const held = of("create")[0].body.lines!;
        expect(held.filter((l) => (l.properties as Record<string, unknown>).call)).toHaveLength(1);
        const [settle] = of("settle");
        if (!settle) {
          expect(of("release")).toHaveLength(1);
          continue;
        }
        const events = recorded(held, settle.lines);
        expect(
          events.filter((e) => e.call === true),
          JSON.stringify({ config, usage }),
        ).toHaveLength(1);
      }
    }
  });

  it("releases a call that recorded no tokens, its request line included", async () => {
    const { ai, of } = setup();
    const p = provider(() =>
      json(200, { object: "list", data: [], model: "text-embedding-4", usage: { prompt_tokens: 0, total_tokens: 0 } }),
    );
    await ai.fromToken(principal).fetch({ feature: { input: "tokens", requests: "ai_requests" }, fetch: p.fetch })(
      OPENAI_EMBEDDINGS,
      post({ model: "text-embedding-4", input: "x" }),
    );
    await ai.flush();
    expect(of("settle")).toEqual([]);
    expect(of("release")).toEqual([{ op: "release", holdId: "hold_1" }]);
  });

  it("is on the request line when requests are all that is metered", async () => {
    const { ai, of } = setup();
    await ai.fromToken(principal).fetch({ feature: { requests: "ai_requests" }, fetch: provider(() => json(200, anthropicMessage)).fetch })(
      ANTHROPIC,
      post(anthropicBody),
    );
    await ai.flush();
    expect(of("create")[0].body.lines!.map((l) => [l.feature, l.quantity])).toEqual([["ai_requests", "1"]]);
    expect(marker(of("create")[0].body.lines!)).toEqual([true]);
    expect(of("settle")[0].lines.map((l) => [l.feature, l.quantity])).toEqual([["ai_requests", "1"]]);
    expect(marker(of("settle")[0].lines)).toEqual([true]);
  });
});
