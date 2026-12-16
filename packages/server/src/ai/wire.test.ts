import { describe, expect, it } from "vitest";

import { SSEParser, type SSEEvent } from "./sse";
import { mapUsage, readRequest, utf8Length, wireFormatOf, type ReadRequest } from "./wire";

const OPTIONS = { divisor: 3, partTokens: 1600, defaultMaxOutputTokens: 4096 };
const read = (url: string, body: unknown): ReadRequest => {
  const u = new URL(url);
  const r = readRequest(wireFormatOf("POST", u)!, u, body, OPTIONS);
  if ("unreadable" in r) throw new Error(r.unreadable);
  return r;
};

describe("SSEParser", () => {
  it("reads events across chunks, CRLF line ends, multi-line data and comments", () => {
    const events: SSEEvent[] = [];
    const parser = new SSEParser();
    const bytes = new TextEncoder().encode(': ping\r\nevent: a\r\ndata: one\r\ndata: two\r\n\r\ndata: {"x":1}\n\ndata: last');
    for (let i = 0; i < bytes.length; i += 3) parser.push(bytes.slice(i, i + 3), (e) => events.push(e));
    parser.end((e) => events.push(e));
    expect(events).toEqual([{ event: "a", data: "one\ntwo" }, { data: '{"x":1}' }, { data: "last" }]);
  });

  it("keeps a multi-byte character split between chunks", () => {
    const events: SSEEvent[] = [];
    const parser = new SSEParser();
    const bytes = new TextEncoder().encode("data: héllo €\n\n");
    for (const b of bytes) parser.push(new Uint8Array([b]), (e) => events.push(e));
    expect(events).toEqual([{ data: "héllo €" }]);
  });
});

describe("readRequest", () => {
  it("recognises the four formats under any base URL, and nothing else", () => {
    expect(wireFormatOf("POST", new URL("https://gw.example.com/openai/v1/chat/completions"))).toBe("openai_chat");
    expect(wireFormatOf("POST", new URL("https://x.openai.azure.com/openai/deployments/d1/chat/completions?api-version=1"))).toBe(
      "openai_chat",
    );
    expect(wireFormatOf("POST", new URL("https://api.openai.com/v1/responses/"))).toBe("openai_responses");
    expect(wireFormatOf("POST", new URL("https://api.openai.com/v1/embeddings"))).toBe("openai_embeddings");
    expect(wireFormatOf("POST", new URL("https://api.anthropic.com/v1/messages"))).toBe("anthropic_messages");
    expect(wireFormatOf("GET", new URL("https://api.anthropic.com/v1/messages"))).toBeUndefined();
    expect(wireFormatOf("POST", new URL("https://api.anthropic.com/v1/messages/batches"))).toBeUndefined();
    expect(wireFormatOf("POST", new URL("https://api.openai.com/v1/responses/input_tokens"))).toBeUndefined();
  });

  it("takes an Azure deployment as the model", () => {
    expect(read("https://x.openai.azure.com/openai/deployments/gpt-6-prod/chat/completions?api-version=1", { messages: [] }).model).toBe(
      "gpt-6-prod",
    );
  });

  it("estimates text by UTF-8 bytes, media by the allowance, and plain-text documents as text", () => {
    const r = read("https://api.anthropic.com/v1/messages", {
      model: "m",
      max_tokens: 10,
      system: [{ type: "text", text: "abc", cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(9000) } },
            { type: "document", source: { type: "text", media_type: "text/plain", data: "€€" } },
            { type: "text", text: "hi" },
          ],
        },
      ],
    });
    // 3 + 6 + 2 bytes = 11, so 4 tokens; one image.
    expect(r.inputEstimate).toBe(1604);
    expect(r.maxOutput).toBe(10);
    expect(r.estimated).toBe(true);
    expect(utf8Length("€😀")).toBe(7);
  });

  it("holds Chat Completions output for each of n choices", () => {
    expect(read("https://api.openai.com/v1/chat/completions", { model: "m", n: 3, max_tokens: 100, messages: [] }).maxOutput).toBe(300);
  });

  it("does not count a Responses request that uses a stored prompt", () => {
    expect(read("https://api.openai.com/v1/responses", { model: "m", prompt: { id: "pmpt_1" }, input: "x" }).count).toBeUndefined();
    expect(read("https://api.openai.com/v1/responses?x=1", { model: "m", input: "x" }).count?.url).toBe(
      "https://api.openai.com/v1/responses/input_tokens?x=1",
    );
  });

  it("does not count an Anthropic request with the MCP connector, a server tool or a file source; does with the advisor", () => {
    const base = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] };
    const url = "https://api.anthropic.com/v1/messages";
    expect(read(url, { ...base, mcp_servers: [{ type: "url", url: "https://m" }] }).count).toBeUndefined();
    expect(read(url, { ...base, tools: [{ type: "code_execution_20250825", name: "code_execution" }] }).count).toBeUndefined();
    const fileDoc = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "document", source: { type: "file", file_id: "f" } }] }],
    };
    expect(read(url, { ...base, messages: [fileDoc] }).count).toBeUndefined();
    expect(
      read(url, {
        ...base,
        tools: [
          { type: "advisor_20260301", name: "advisor" },
          { name: "custom_tool", input_schema: {} },
        ],
      }).count,
    ).toBeDefined();
  });

  it("says why a body cannot be metered", () => {
    const u = new URL("https://api.anthropic.com/v1/messages");
    expect(readRequest("anthropic_messages", u, [], OPTIONS)).toEqual({ unreadable: "the request body is not a JSON object" });
    expect(readRequest("anthropic_messages", u, { messages: [] }, OPTIONS)).toEqual({ unreadable: "the request names no model" });
  });
});

describe("mapUsage", () => {
  it("keeps OpenAI's uncached input apart from cached and cache-write input", () => {
    expect(
      mapUsage("openai_chat", {
        prompt_tokens: 100,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 64, cache_write_tokens: 16 },
      }),
    ).toEqual({
      input: 20,
      cachedInput: 64,
      cacheWrite: 16,
      output: 5,
    });
    expect(mapUsage("openai_embeddings", { prompt_tokens: 8, total_tokens: 8 })).toEqual({
      input: 8,
      cachedInput: 0,
      cacheWrite: 0,
      output: 0,
    });
  });

  it("reads Anthropic's three input fields as they are", () => {
    expect(
      mapUsage("anthropic_messages", { input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, output_tokens: 9 }),
    ).toEqual({
      input: 3,
      cachedInput: 2,
      cacheWrite: 1,
      output: 9,
    });
  });
});
