import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { Pontive } from "../management";
import { resetOidcCaches } from "../oidc";
import { createResourceServer, type ResourceServer } from "../resource-server";
import { requireAndConsume, requireAndHold, type NodeRequestLike } from "../resource-server-express";
import { authInfo, withToolScopes } from "../resource-server-mcp";
import { callDigest } from "./call";
import { CallerError } from "./errors";

const ISSUER = "https://acme.auth.us.pontive.app";
const RESOURCE = "https://api.acme.com/mcp";
const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";

let signingKey: { privateKey: CryptoKey; jwk: JWK };

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } };
});

async function token(claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    aud: RESOURCE,
    exp: now + 600,
    iat: now,
    sub: "user_alice",
    client_id: "agt_research",
    org_id: "org_acme",
    scope: "invoices:pay",
    act: { sub: "agt_research", agent_instance: "pod-7f3" },
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .sign(signingKey.privateKey);
}

type Seen = { method: string; path: string; body?: Record<string, unknown> };

/** The issuer's keys, and Pontive's decision and hold routes, answered by `answer`. */
function network(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [signingKey.jwk] });
    const s: Seen = {
      method: init?.method ?? "GET",
      path: new URL(url).pathname,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    };
    seen.push(s);
    return answer(s);
  }) as typeof fetch;
  const rs = createResourceServer({ issuer: ISSUER, resource: RESOURCE, fetch: fetchFn, unlistedTools: "allow", logger: { warn: () => {} } });
  const pontive = new Pontive({ secretKey: KEY, fetch: fetchFn, env: {} });
  return { rs, pontive, seen };
}

const authorized = { allowed: true, reason: null, refused_side: null, approval_request: null, retry_after: null };
const consumed = {
  object: "decision",
  allowed: true,
  refused_by: null,
  reason: null,
  transaction_id: "tx",
  authorization: authorized,
  entitlement: { object: "entitlement_consumption", allowed: true, reason: null, event_id: "usage_1", warnings: [], on_unavailable: "allow" },
};
const heldDecision = {
  ...consumed,
  entitlement: {
    object: "entitlement_hold",
    allowed: true,
    reason: null,
    feature: null,
    limit: null,
    hold: { hold_id: "hold_1", status: "held", expires_at: new Date(Date.now() + 600_000).toISOString(), lines: [] },
    near_limit: false,
    replayed: false,
    warnings: [],
    on_unavailable: { llm_output_tokens: "allow" },
  },
};
const actorLimit = {
  actor_limit_id: "alim_1",
  source: "customer",
  target: { type: "actor", actor_type: "agent", actor_id: "agt_research", per: null },
  counts: null,
  measure: { feature: "ai_credits", pricing_unit: null },
  allowance: "500",
  used: "496",
};
const refusedByLimit = {
  ...consumed,
  allowed: false,
  refused_by: "entitlement",
  reason: "actor_limit_reached",
  entitlement: { ...consumed.entitlement, allowed: false, reason: "actor_limit_reached", event_id: null, limit: actorLimit },
};
const ok = (s: Seen) =>
  s.path === "/v1/transactions/authorize"
    ? Response.json(s.body?.mode === "hold" ? heldDecision : consumed)
    : Response.json({ object: "hold", id: "hold_1", status: "released" });

/** An Express response, recorded, with `locals` and the `finish` and `close` events. */
function fakeRes() {
  const listeners: Record<string, (() => void)[]> = {};
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    locals: {} as Record<string, unknown>,
    ended: Promise.withResolvers<void>(),
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body?: string | Uint8Array) {
      this.body = body === undefined ? undefined : typeof body === "string" ? body : new TextDecoder().decode(body);
      this.ended.resolve();
    },
    on(event: string, listener: () => void) {
      (listeners[event] ??= []).push(listener);
      return res;
    },
    emit(event: string) {
      for (const l of listeners[event] ?? []) l();
    },
  };
  return res;
}

type Req = NodeRequestLike & { params: { id: string } };

/** A request Express matched to `POST /invoices/:id/pay`, or `route`, as it hands a route's middleware. */
function routed(headers: Req["headers"], id: string, route = "/invoices/:id/pay", query = ""): Req {
  const url = `${route.replace(":id", encodeURIComponent(id))}${query}`;
  return { method: "POST", url, originalUrl: url, baseUrl: "", route: { path: route }, headers, params: { id } };
}

/** Runs a middleware: resolves with the error passed to `next`, or the response it answered. */
async function run(mw: (req: Req, res: ReturnType<typeof fakeRes>, next: (err?: unknown) => void) => void, req: Req) {
  const res = fakeRes();
  const passed = await new Promise<{ next: boolean; err?: unknown }>((resolve) => {
    mw(req, res, (err) => resolve({ next: true, err }));
    void res.ended.promise.then(() => resolve({ next: false }));
  });
  return { res, ...passed };
}

beforeEach(() => resetOidcCaches());

describe("express: requireAndConsume", () => {
  const options = (rs: ResourceServer, pontive: Pontive) => ({
    transactions: pontive.transactions,
    scopes: ["invoices:pay"],
    permission: "invoice_pay",
    resource: (req: Req) => ({ type: "invoice", id: req.params.id }),
    feature: "ai_credits",
    quantity: 12,
    transactionId: (req: Req) => req.headers["idempotency-key"] as string | undefined,
    summary: (req: Req) => `Pay invoice ${req.params.id}`,
    details: () => ({ amount: "2500.00" }),
  });

  it("decides the route with the bearer token, and puts the decision in res.locals", async () => {
    const { rs, pontive, seen } = network(ok);
    const bearer = await token();
    const req = routed({ authorization: `Bearer ${bearer}`, "idempotency-key": "idem_1" }, "res_inv42");
    const { res, next, err } = await run(requireAndConsume(rs, options(rs, pontive)), req);
    expect(next).toBe(true);
    expect(err).toBeUndefined();
    expect(res.locals.decision).toMatchObject({ allowed: true });
    expect(req.principal?.sub).toBe("user_alice");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body).toMatchObject({
      token: bearer,
      permission: "invoice_pay",
      resource: { type: "invoice", id: "res_inv42" },
      mode: "consume",
      feature: "ai_credits",
      quantity: "12",
      transaction_id: "idem_1",
      call_digest: await callDigest({ name: "POST /invoices/{id}/pay", arguments: { path: { id: "res_inv42" }, query: {} } }),
      approval: { summary: "Pay invoice res_inv42" },
    });
    expect((seen[0]!.body!.approval as { details_digest?: string }).details_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("answers a refusal by entitlement 402, with the reason and the limit", async () => {
    const { rs, pontive } = network(() => Response.json(refusedByLimit));
    const req = routed({ authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" }, "res_inv42");
    const { res, next } = await run(requireAndConsume(rs, options(rs, pontive)), req);
    expect(next).toBe(false);
    expect(res.statusCode).toBe(402);
    expect(JSON.parse(res.body!)).toEqual({
      error: { code: "actor_limit_reached", message: "limit reached for this agent (496 of 500 ai_credits)", limit: actorLimit },
    });
  });

  it("tests the scopes before asking, and answers 400 without a transaction id", async () => {
    const { rs, pontive, seen } = network(ok);
    const scoped = await run(
      requireAndConsume(rs, options(rs, pontive)),
      routed({ authorization: `Bearer ${await token({ scope: "invoices:read" })}`, "idempotency-key": "idem_1" }, "res_inv42"),
    );
    expect(scoped.res.statusCode).toBe(403);
    expect(scoped.res.headers["www-authenticate"]).toContain('error="insufficient_scope"');
    const unkeyed = await run(requireAndConsume(rs, options(rs, pontive)), routed({ authorization: `Bearer ${await token()}` }, "res_inv42"));
    expect(unkeyed.res.statusCode).toBe(400);
    expect(JSON.parse(unkeyed.res.body!).error.code).toBe("transaction_id_required");
    expect(seen).toEqual([]);
  });

  it("passes an error it does not answer to next", async () => {
    const { rs, pontive } = network(() =>
      Response.json({ error: { code: "customer_unresolved", message: "no Customer" } }, { status: 422 }),
    );
    const { next, err } = await run(
      requireAndConsume(rs, options(rs, pontive)),
      routed({ authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" }, "res_inv42"),
    );
    expect(next).toBe(true);
    expect(err).toMatchObject({ status: 422, code: "customer_unresolved" });
  });

  it("digests the route's call: its method and path template from the mount, its path parameters and its query, read as a form", async () => {
    const { rs, pontive, seen } = network(ok);
    const req: Req = {
      method: "post",
      url: "/invoices/res%2Finv%2042/pay?expand=lines&expand=payer&note=a+b&flag&tags[]=x",
      originalUrl: "/v1/invoices/res%2Finv%2042/pay?expand=lines&expand=payer&note=a+b&flag&tags[]=x",
      baseUrl: "/v1",
      route: { path: "/invoices/:id/pay" },
      headers: { authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" },
      params: { id: "res/inv 42" },
    };
    const { next } = await run(requireAndConsume(rs, options(rs, pontive)), req);
    expect(next).toBe(true);
    expect(seen[0]!.body!.call_digest).toBe(
      await callDigest({
        name: "POST /v1/invoices/{id}/pay",
        arguments: { path: { id: "res/inv 42" }, query: { expand: ["lines", "payer"], note: ["a b"], flag: [""], "tags[]": ["x"] } },
      }),
    );
  });

  it("digests the call the route names, and passes a route matched by no path string to next", async () => {
    const { rs, pontive, seen } = network(ok);
    const headers = { authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" };
    const named = requireAndConsume(rs, { ...options(rs, pontive), call: (req: Req) => ({ arguments: { id: req.params.id, body: { amount: "2500.00" } } }) });
    expect((await run(named, routed(headers, "res_inv42"))).next).toBe(true);
    expect(seen[0]!.body!.call_digest).toBe(
      await callDigest({ name: "POST /invoices/{id}/pay", arguments: { id: "res_inv42", body: { amount: "2500.00" } } }),
    );
    const unrouted = { ...routed(headers, "res_inv42"), route: { path: /^\/invoices\/(\w+)\/pay$/ } };
    const { next, err } = await run(requireAndConsume(rs, options(rs, pontive)), unrouted);
    expect(next).toBe(true);
    expect(err).toMatchObject({ code: "no_route_template" });
    expect(seen).toHaveLength(1);
    const given = requireAndConsume(rs, { ...options(rs, pontive), call: () => ({ name: "POST /invoices/{id}/pay" }) });
    expect((await run(given, unrouted)).next).toBe(true);
    expect(seen[1]!.body!.call_digest).toBe(await callDigest({ name: "POST /invoices/{id}/pay", arguments: { path: { id: "res_inv42" }, query: {} } }));
  });

  it("answers a call its caller can fix 400 invalid_request with the SDK's words, never an error's text, and logs it", async () => {
    const { rs, pontive, seen } = network(ok);
    const warn = vi.fn();
    const headers = { authorization: `Bearer ${await token()}` };
    const answer = async (mw: Parameters<typeof run>[0], req: Req) => {
      const { res, next } = await run(mw, req);
      expect(next).toBe(false);
      expect(res.statusCode).toBe(400);
      return JSON.parse(res.body!) as { error: { code: string; message: string } };
    };

    // A transaction id the decision route would refuse.
    const long = { ...headers, "idempotency-key": "k".repeat(129) };
    expect(await answer(requireAndConsume(rs, { ...options(rs, pontive), logger: { warn } }), routed(long, "res_inv42"))).toEqual({
      error: { code: "invalid_request", message: "the call's transaction id is not 1 to 128 printable ASCII characters" },
    });
    // A function of the options that throws a CallerError tells the caller what to change.
    const told = requireAndConsume(rs, {
      ...options(rs, pontive),
      logger: { warn },
      resource: () => {
        throw new CallerError("the invoice id is not a Pontive id");
      },
    });
    expect(await answer(told, routed({ ...headers, "idempotency-key": "idem_1" }, "res_inv42"))).toEqual({
      error: { code: "invalid_request", message: "the invoice id is not a Pontive id" },
    });
    // Anything else it throws is the same words, whatever it said.
    const thrown = requireAndConsume(rs, {
      ...options(rs, pontive),
      logger: { warn },
      details: () => {
        throw new Error("SELECT amount FROM invoices WHERE id = 'res_inv42': connection refused at 10.0.0.7");
      },
    });
    const body = await answer(thrown, routed({ ...headers, "idempotency-key": "idem_1" }, "res_inv42"));
    expect(body).toEqual({ error: { code: "invalid_request", message: "The call could not be decided as sent." } });
    // Details RFC 8785 cannot canonicalize.
    const infinite = requireAndConsume(rs, { ...options(rs, pontive), logger: { warn }, details: () => ({ amount: Infinity }) });
    expect(await answer(infinite, routed({ ...headers, "idempotency-key": "idem_1" }, "res_inv42"))).toEqual({
      error: {
        code: "invalid_request",
        message: "the call's details cannot be canonicalized: a member is named twice, a number is out of range, or a string is not UTF-8",
      },
    });
    expect(seen).toEqual([]);
    // Each is logged with its error, which the caller never saw.
    expect(warn).toHaveBeenCalledTimes(4);
    expect(String(warn.mock.calls[2]![1])).toContain("connection refused");
    // A hold's lines are read the same way.
    const lines = requireAndHold(rs, {
      transactions: pontive.transactions,
      permission: "document_summarize",
      resource: () => ({ type: "document", id: "res_doc7" }),
      transactionId: () => "idem_1",
      logger: { warn },
      lines: () => {
        throw new TypeError("lines[0].quantity is not a number");
      },
    });
    expect((await answer(lines, routed({ ...headers }, "res_doc7"))).error.message).toBe("The call could not be decided as sent.");
  });

  it("answers a transaction id billing will not replay 422 with its code", async () => {
    for (const code of ["idempotency_key_reused", "idempotency_key_exhausted"]) {
      const { rs, pontive } = network(() => Response.json({ error: { code, message: "no" } }, { status: 422 }));
      const { res, next } = await run(
        requireAndConsume(rs, options(rs, pontive)),
        routed({ authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" }, "res_inv42"),
      );
      expect(next).toBe(false);
      expect(res.statusCode).toBe(422);
      expect(JSON.parse(res.body!).error.code).toBe(code);
    }
  });
});

describe("express: requireAndHold", () => {
  const holdRoute = (rs: ResourceServer, pontive: Pontive) =>
    requireAndHold(rs, {
      transactions: pontive.transactions,
      permission: "document_summarize",
      resource: (req: Req) => ({ type: "document", id: req.params.id }),
      transactionId: (req: Req) => req.headers["idempotency-key"] as string | undefined,
      lines: [{ feature: "llm_output_tokens", quantity: 1024 }],
    });

  async function held(answer: (s: Seen) => Response = ok) {
    const { rs, pontive, seen } = network(answer);
    const req = routed({ authorization: `Bearer ${await token()}`, "idempotency-key": "idem_1" }, "res_doc7", "/documents/:id/summarize");
    const { res, next } = await run(holdRoute(rs, pontive), req);
    expect(next).toBe(true);
    const after = () => seen.filter((s) => s.path !== "/v1/transactions/authorize");
    return { res, pontive, after };
  }

  it("settles what the handler reports in res.locals.usage", async () => {
    const { res, pontive, after } = await held();
    expect(res.locals.hold).toMatchObject({ holdId: "hold_1" });
    res.locals.usage = [{ feature: "llm_output_tokens", quantity: 301 }];
    res.emit("finish");
    res.emit("close");
    await pontive.transactions.flush();
    expect(after()).toEqual([
      { method: "POST", path: "/v1/entitlements/holds/hold_1/settle", body: { lines: [{ feature: "llm_output_tokens", quantity: "301" }] } },
    ]);
  });

  it("settles the held lines when a handler that succeeded reports none", async () => {
    const { res, pontive, after } = await held();
    res.emit("finish");
    await pontive.transactions.flush();
    expect(after()[0]!.body).toEqual({ lines: [{ feature: "llm_output_tokens", quantity: "1024" }] });
  });

  it("releases the hold when the handler failed", async () => {
    const { res, pontive, after } = await held();
    res.statusCode = 500;
    res.emit("finish");
    await pontive.transactions.flush();
    expect(after().map((s) => s.path)).toEqual(["/v1/entitlements/holds/hold_1/release"]);
  });

  it("leaves the hold to expire when the connection closed before the response", async () => {
    const { res, pontive, after } = await held();
    res.emit("close");
    await pontive.transactions.flush();
    expect(after()).toEqual([]);
  });
});

describe("mcp: withToolScopes' per-tool decisions", () => {
  async function connected(answer: (s: Seen) => Response, register: (server: McpServer) => void, session = "mcp_s81Hq2") {
    const { rs, pontive, seen } = network(answer);
    const server = withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs, {
      transactions: pontive.transactions,
      tools: {
        pay_invoice: {
          permission: "invoice_pay",
          resource: (args) => ({ type: "invoice", id: String(args.id) }),
          feature: "ai_credits",
          quantity: (args) => String(args.credits),
        },
        summarize: {
          permission: "document_summarize",
          resource: (args) => ({ type: "document", id: String(args.id) }),
          lines: [{ feature: "llm_output_tokens", quantity: 4096 }],
          usage: (result) => {
            const used = (result as { structuredContent?: { outputTokens?: number } }).structuredContent?.outputTokens;
            return used === undefined ? undefined : [{ feature: "llm_output_tokens", quantity: used }];
          },
        },
      },
    });
    register(server);
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    serverSide.sessionId = session;
    const replies = new Map<number, PromiseWithResolvers<JSONRPCMessage>>();
    client.onmessage = (m) => {
      if ("id" in m && typeof m.id === "number") replies.get(m.id)?.resolve(m);
    };
    await server.connect(serverSide);
    await client.start();
    const info = authInfo(rs, await rs.verifyToken(await token()));
    let id = 16;
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = Promise.withResolvers<JSONRPCMessage>();
      replies.set(++id, reply);
      await client.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, { authInfo: info });
      return ((await reply.promise) as { result?: { isError?: boolean; content: { text: string }[] } }).result!;
    };
    return { call, seen, pontive };
  }

  const done = { content: [{ type: "text" as const, text: "done" }] };
  const payArgs = { id: z.string(), credits: z.number() };
  // The first 32 hex characters of the SHA-256 of the session id, mcp_s81Hq2 (56 §6.2).
  const sessionHash = "9bff0885932270b970b23e078c031989";

  it("decides a paid tool before it runs, by the session id's hash and the request id", async () => {
    const handler = vi.fn(async () => done);
    const { call, seen } = await connected(ok, (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler));
    expect((await call("pay_invoice", { id: "res_inv42", credits: 12 })).isError).toBeFalsy();
    expect(handler).toHaveBeenCalledOnce();
    expect(seen[0]!.body).toMatchObject({
      permission: "invoice_pay",
      resource: { type: "invoice", id: "res_inv42" },
      mode: "consume",
      feature: "ai_credits",
      quantity: "12",
      transaction_id: `${sessionHash}:17`,
      call_digest: await callDigest({ name: "pay_invoice", arguments: { id: "res_inv42", credits: 12 } }),
    });
  });

  it("digests the tool's arguments as sent, every member kept, and takes the idempotency_key argument as the transaction id", async () => {
    const handler = vi.fn(async (args: unknown) => (expect(args).toEqual({ id: "res_inv42", credits: 12 }), done));
    const { call, seen } = await connected(ok, (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler));
    const sent = { id: "res_inv42", credits: 12, idempotency_key: "pay-42", note: { b: 1, a: [2, 1] } };
    expect((await call("pay_invoice", sent)).isError).toBeFalsy();
    expect(handler).toHaveBeenCalledOnce();
    expect(seen[0]!.body).toMatchObject({ transaction_id: "pay-42", call_digest: await callDigest({ name: "pay_invoice", arguments: sent }) });
  });

  it("answers a transaction id billing will not replay as a tool error, and runs nothing", async () => {
    const handler = vi.fn(async () => done);
    const { call } = await connected(
      () => Response.json({ error: { code: "idempotency_key_reused", message: "no" } }, { status: 422 }),
      (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler),
    );
    const result = await call("pay_invoice", { id: "res_inv42", credits: 12, idempotency_key: "pay-42" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(
      'The tool "pay_invoice" was not run: its idempotency key was already used for a different call (idempotency_key_reused); call again with a new key.',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses paid tools on a server that has a tool already, whose calls it could not read as sent", () => {
    const { rs, pontive } = network(ok);
    const server = new McpServer({ name: "t", version: "1.0.0" });
    server.registerTool("read_file", { description: "Read" }, async () => done);
    const tools = { pay_invoice: { permission: "p", resource: { type: "t", id: "i" } } };
    expect(() => withToolScopes(server, rs, { transactions: pontive.transactions, tools })).toThrow("before registering any tool");
    expect(() => withToolScopes(server, rs)).not.toThrow();
  });

  it("answers a refusal as a tool error naming the reason and the limit, and runs nothing", async () => {
    const handler = vi.fn(async () => done);
    const { call } = await connected(
      () => Response.json(refusedByLimit),
      (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler),
    );
    const result = await call("pay_invoice", { id: "res_inv42", credits: 12 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe('The tool "pay_invoice" was not run: limit reached for this agent (496 of 500 ai_credits).');
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers an approval the decision needs with the approval URL", async () => {
    const url = "https://acme.auth.us.pontive.app/approve?approval_request=apr_1";
    const { call } = await connected(
      () =>
        Response.json({
          ...consumed,
          allowed: false,
          refused_by: "approval",
          reason: "approval_required",
          authorization: { ...authorized, allowed: false, reason: "approval_required", approval_request: { id: "apr_1", status: "pending", url } },
        }),
      (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, async () => done),
    );
    const result = await call("pay_invoice", { id: "res_inv42", credits: 12 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(url);
  });

  it("settles a held tool from the usage it returns, and releases one that answers a tool error", async () => {
    let fail = false;
    const { call, seen, pontive } = await connected(ok, (s) =>
      s.registerTool("summarize", { description: "Summarize", inputSchema: { id: z.string() } }, async () =>
        fail ? { content: [{ type: "text" as const, text: "no" }], isError: true } : { ...done, structuredContent: { outputTokens: 301 } },
      ),
    );
    await call("summarize", { id: "res_doc7" });
    fail = true;
    await call("summarize", { id: "res_doc7" });
    await pontive.transactions.flush();
    expect(seen.filter((s) => s.path !== "/v1/transactions/authorize")).toEqual([
      { method: "POST", path: "/v1/entitlements/holds/hold_1/settle", body: { lines: [{ feature: "llm_output_tokens", quantity: "301" }] } },
      { method: "POST", path: "/v1/entitlements/holds/hold_1/release" },
    ]);
    expect(seen.filter((s) => s.path === "/v1/transactions/authorize").map((s) => s.body!.transaction_id)).toEqual([`${sessionHash}:17`, `${sessionHash}:18`]);
  });

  it("answers a call that cannot be decided as a tool error with the SDK's words, never an error's text, and runs nothing", async () => {
    const handler = vi.fn(async () => done);
    const notRun = (why: string) => `The tool "pay_invoice" was not run: ${why}.`;
    const { call } = await connected(ok, (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler));
    // An idempotency_key the decision route would refuse.
    const long = await call("pay_invoice", { id: "res_inv42", credits: 12, idempotency_key: "k".repeat(129) });
    expect(long).toMatchObject({ isError: true });
    expect(long.content[0]!.text).toBe(
      notRun(
        "it could not be decided: the call's transaction id is invalid; call again with an idempotency_key argument of 1 to 128 printable ASCII characters",
      ),
    );
    // Pontive's refusal of the request itself is the generic words, not Pontive's.
    const refusing = await connected(
      () => Response.json({ error: { code: "invalid_request", message: "permission: invoice_pay is not a permission of the API" } }, { status: 400 }),
      (s) => s.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler),
    );
    const refused = await refusing.call("pay_invoice", { id: "res_inv42", credits: 12, idempotency_key: "pay-42" });
    expect(refused.content[0]!.text).toBe(notRun("it could not be decided"));
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers what a function of the tool's map throws in the SDK's words, its CallerError's message or the same words, and logs it", async () => {
    const { rs, pontive } = network(ok);
    const warn = vi.fn();
    const handler = vi.fn(async () => done);
    const server = withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs, {
      transactions: pontive.transactions,
      logger: { warn },
      tools: {
        pay_invoice: {
          permission: "invoice_pay",
          resource: (args) => {
            if (args.id === "told") throw new CallerError("call again with an invoice id from list_invoices");
            throw new Error("SELECT * FROM invoices: connection refused at 10.0.0.7");
          },
          feature: "ai_credits",
        },
        unbilled: { permission: "invoice_pay", resource: { type: "invoice", id: "i" } },
      },
    });
    server.registerTool("pay_invoice", { description: "Pay", inputSchema: payArgs }, handler);
    server.registerTool("unbilled", { description: "No feature" }, handler);
    const [client, serverSide] = InMemoryTransport.createLinkedPair();
    serverSide.sessionId = "mcp_s81Hq2";
    const replies = new Map<number, PromiseWithResolvers<JSONRPCMessage>>();
    client.onmessage = (m) => {
      if ("id" in m && typeof m.id === "number") replies.get(m.id)?.resolve(m);
    };
    await server.connect(serverSide);
    await client.start();
    const info = authInfo(rs, await rs.verifyToken(await token()));
    let id = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = Promise.withResolvers<JSONRPCMessage>();
      replies.set(++id, reply);
      await client.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, { authInfo: info });
      return ((await reply.promise) as { result?: { isError?: boolean; content: { text: string }[] } }).result!;
    };
    expect((await call("pay_invoice", { id: "told", credits: 1 })).content[0]!.text).toBe(
      'The tool "pay_invoice" was not run: it could not be decided: call again with an invoice id from list_invoices.',
    );
    expect((await call("pay_invoice", { id: "other", credits: 1 })).content[0]!.text).toBe(
      'The tool "pay_invoice" was not run: it could not be decided as sent.',
    );
    // A map the server got wrong is its own error: the generic words, logged.
    expect((await call("unbilled", {})).content[0]!.text).toBe('The tool "unbilled" was not run: it could not be decided.');
    expect(handler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(String(warn.mock.calls[1]![1])).toContain("connection refused");
  });

  it("leaves a tool outside the map undecided, and needs transactions for a map", async () => {
    const { call, seen } = await connected(ok, (s) => s.registerTool("read_file", { description: "Read" }, async () => done));
    expect((await call("read_file", {})).isError).toBeFalsy();
    expect(seen).toEqual([]);
    const { rs } = network(ok);
    expect(() => withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs, { tools: { x: { permission: "p", resource: { type: "t", id: "i" } } } })).toThrow(
      "need transactions",
    );
  });
});
