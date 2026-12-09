import { describe, expect, it } from "vitest";

import {
  approvalDigest,
  ApprovalDeniedError,
  ApprovalError,
  approvalErrorOf,
  ApprovalRequiredError,
  ApprovalUnavailableError,
  approvalWireContext,
  canonicalJson,
  clampSummary,
} from "./approval";

// pontive-spec 51 §6.2: the vectors every SDK's tests share. The arguments are
// JSON text, parsed as a server would receive them (so 2500.0 is 2500).
const VECTORS: [string, string, string][] = [
  ["{}", "{}", "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],
  [
    '{"path":"src/app.ts","content":"hi"}',
    '{"content":"hi","path":"src/app.ts"}',
    "sha256:9ce8541564051a5ff6ff293af87d70b179ba97462110a2d338ebf08aa6610ef1",
  ],
  [
    '{"invoice":"INV-0042","amount":2500.0,"currency":"AUD"}',
    '{"amount":2500,"currency":"AUD","invoice":"INV-0042"}',
    "sha256:1051a3b271461a58566f44778b7e1ccdb4d859bafa5aae5966b1d27de8f8a414",
  ],
  [
    '{"b":[3,{"z":true,"a":null}],"a":"é😀","n":-0.5,"big":1e21,"x":1.0}',
    '{"a":"é😀","b":[3,{"a":null,"z":true}],"big":1e+21,"n":-0.5,"x":1}',
    "sha256:0f4c60a0d1fbb61947e4c0627a9159099b794db4d109d2e40251a704037e8af0",
  ],
  ['{"é":1,"e":2,"Z":3}', '{"Z":3,"e":2,"é":1}', "sha256:296eddcfab96cda8a8310adbc82430c08592083c6fcc7f74873df6ce62b35e2f"],
];

describe("canonical JSON and the details digest (RFC 8785)", () => {
  it.each(VECTORS)("%s", async (args, canonical, digest) => {
    const value: unknown = JSON.parse(args);
    expect(canonicalJson(value)).toBe(canonical);
    expect(await approvalDigest(value)).toBe(digest);
  });

  it("orders keys by UTF-16 code units, not code points", () => {
    // U+FF61 sorts after U+1F600's high surrogate (U+D83D) by code unit, though its code point is lower.
    expect(canonicalJson({ "｡": 1, "😀": 2 })).toBe('{"😀":2,"｡":1}');
  });

  it("writes numbers in ECMAScript form and escapes strings as JSON does", () => {
    expect(canonicalJson([1e-7, 1e21, -0, 0.1 + 0.2, 100])).toBe("[1e-7,1e+21,0,0.30000000000000004,100]");
    expect(canonicalJson("a\"b\\\n\u0001 ")).toBe('"a\\"b\\\\\\n\\u0001 "');
  });

  it("leaves out what JSON leaves out and honours toJSON", () => {
    expect(canonicalJson({ a: undefined, b: () => 1, c: [undefined], d: new Date(0) })).toBe(
      '{"c":[null],"d":"1970-01-01T00:00:00.000Z"}',
    );
  });

  it("refuses what has no JSON form", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson({ n: Infinity })).toThrow(TypeError);
    expect(() => canonicalJson(1n)).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
  });
});

describe("the approval answer", () => {
  const context = {
    reason: "approval_required",
    approval_request: {
      id: "apr_1",
      status: "pending",
      url: "https://auth.acme.com/approve?approval_request=apr_1",
      expires_at: "2026-12-09T05:10:00Z",
      retry_after: 5,
    },
  };

  it("reads approval_required as an ApprovalRequiredError carrying the request", () => {
    const err = approvalErrorOf(context);
    expect(err).toBeInstanceOf(ApprovalRequiredError);
    expect(err).toMatchObject({
      code: "approval_required",
      requestId: "apr_1",
      approvalUrl: "https://auth.acme.com/approve?approval_request=apr_1",
      expiresAt: "2026-12-09T05:10:00Z",
      retryAfter: 5,
      request: { id: "apr_1", status: "pending" },
    });
  });

  it("answers an HTTP caller with §7.2's 403", async () => {
    const res = approvalErrorOf(context)!.toResponse();
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toEqual({
      error: {
        code: "approval_required",
        message: "approval required: an approver decides at https://auth.acme.com/approve?approval_request=apr_1",
        approval_request_id: "apr_1",
        approval_url: "https://auth.acme.com/approve?approval_request=apr_1",
        expires_at: "2026-12-09T05:10:00Z",
        retry_after: 5,
      },
    });
  });

  it("reads a denial and an expiry as ApprovalDeniedError, a limit as an ApprovalError, anything else as no approval matter", () => {
    expect(approvalErrorOf({ ...context, reason: "approval_denied" })).toBeInstanceOf(ApprovalDeniedError);
    expect(approvalErrorOf({ ...context, reason: "approval_expired" })).toMatchObject({ code: "approval_expired", requestId: "apr_1" });
    const limited = approvalErrorOf({ reason: "approval_rate_limited", retry_after: 30 });
    expect(limited).toBeInstanceOf(ApprovalError);
    expect(limited).toMatchObject({ code: "approval_rate_limited", retryAfter: 30, request: undefined });
    expect(approvalErrorOf({ reason: "not_member" })).toBeUndefined();
    expect(approvalErrorOf(undefined)).toBeUndefined();
  });

  it("tells an unavailable gate apart", async () => {
    const err = new ApprovalUnavailableError("no credential");
    expect(err.code).toBe("approval_unavailable");
    const res = err.toResponse();
    expect(res.headers.get("retry-after")).toBeNull();
    expect(await res.json()).toEqual({ error: { code: "approval_unavailable", message: "no credential" } });
  });

  it("puts the approval in context, the tool and a pinned request beside it, the summary cut to 200 characters", () => {
    expect(approvalWireContext({})).toEqual({ approval: {} });
    expect(approvalWireContext({ summary: " Pay ", detailsDigest: "sha256:ab", tool: "pay", requestId: "apr_1" })).toEqual({
      approval: { summary: "Pay", details_digest: "sha256:ab" },
      tool: "pay",
      approval_request_id: "apr_1",
    });
    const cut = clampSummary("😀".repeat(250))!;
    expect([...cut]).toHaveLength(200);
    expect(cut.endsWith("…")).toBe(true);
    expect(clampSummary("   ")).toBeUndefined();
  });
});
