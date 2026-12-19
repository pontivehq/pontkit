import { readFileSync } from "node:fs";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ApprovalDeniedError, ApprovalError, ApprovalRequiredError } from "../approval";
import {
  AuthorizationRefusedError,
  AuthorizationUnavailableError,
  CallerError,
  ConsumeBusyError,
  decisionErrorResponse,
  decisionToolError,
  EntitlementRefusedError,
  EntitlementUnavailableError,
  HeldCall,
  IdempotencyKeyExhaustedError,
  IdempotencyKeyReusedError,
  InsufficientScopeError,
  Pontive,
  PontiveAPIError,
  TransactionIdRequiredError,
  type DecisionPrincipal,
  type RequireAndHoldOptions,
} from "../management";
import { createResourceServer, type Principal } from "../resource-server";
import { withToolScopes } from "../resource-server-mcp";
import type { Payer } from "./availability";
import type { TransactionsDeps } from "./transactions";
import { authorizationRefusalText } from "./errors";

/**
 * pontive-spec 56 §6.1 and §6.2's shared vectors: the contract pontive-python,
 * pontive-go and pontive-conformance copy byte for byte. Each vector is run
 * against a Pontive client whose fetch answers the vector's exchanges, in
 * order, and nothing else; an MCP tool call's through `withToolScopes` and a
 * real MCP server.
 */

type Json = Record<string, unknown>;

interface Exchange {
  request: { method: string; path: string; body?: unknown };
  response: { status: number; headers?: Record<string, string>; body?: unknown };
}

interface WirePayer {
  subject?: { type: string; id: string };
  customer_id?: string;
}

interface Vector {
  name: string;
  call: "require_and_consume" | "require_and_hold" | "mcp_tool_call";
  principal: string;
  /** An MCP tool call's tools/call: its name and arguments as sent. */
  tool?: { name: string; arguments: Json };
  /** An MCP tool call's session id, null on a stateless server, and JSON-RPC request id. */
  mcp?: { session_id: string | null; request_id: string | number };
  options: Json;
  remembered?: { payer: WirePayer; on_unavailable: Record<string, string> }[];
  exchanges: Exchange[];
  then?: { settle?: Json[]; release?: boolean };
  background: Exchange[];
  returns: "answer" | Json | null;
  hold_id?: string | null;
  remembers?: { payer: WirePayer; on_unavailable: Record<string, string> }[];
  error: Json | null;
  http?: { status: number; code: string; message?: string; headers?: Record<string, string>; limit?: unknown } | null;
  tool_error?: string;
}

interface Vectors {
  kinds: Record<string, string>;
  tool_error_texts: {
    template: string;
    authorization: Record<string, string>;
    transaction_id: Record<string, string>;
    invalid_request: Record<string, string>;
  };
  principals: Record<string, { token: string; audience: string; claims: Json }>;
  vectors: Vector[];
}

const FILE: Vectors = JSON.parse(readFileSync(new URL("./testdata/decision-vectors.json", import.meta.url), "utf8")) as Vectors;
const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";
const AUTHZ = "https://authz.us.pontive.com";
const ISSUER = "https://acme.auth.us.pontive.app";

type Claims = { sub: string; client_id: string; org_id?: string; scope?: string; act?: { sub: string; agent_instance?: string } };

/** The principal the resource-server middleware verifies from the vector's token, audience and claims. */
function principalOf(name: string): DecisionPrincipal {
  const { token, audience, claims } = FILE.principals[name]!;
  const c = claims as Claims;
  return {
    sub: c.sub,
    ...(c.org_id ? { orgId: c.org_id } : {}),
    ...(c.act ? { actor: { sub: c.act.sub, ...(c.act.agent_instance ? { agentInstance: c.act.agent_instance } : {}) } } : {}),
    token,
    scopes: (c.scope ?? "").split(" ").filter(Boolean),
    audience,
  };
}

/** The same, as the resource server hands an MCP tool its `Principal`. */
function resourceServerPrincipalOf(name: string): Principal {
  const { token, audience, claims } = FILE.principals[name]!;
  const c = claims as Claims;
  const base = {
    sub: c.sub,
    kind: "user" as const,
    clientId: c.client_id,
    ...(c.org_id ? { orgId: c.org_id } : {}),
    roles: [],
    permissions: [],
    approvalPermissions: [],
    scopes: (c.scope ?? "").split(" ").filter(Boolean),
    approvalScopes: [],
    token,
    audience,
    claims,
  };
  return c.act
    ? { ...base, isDelegated: true, actor: { sub: c.act.sub, kind: "agent", ...(c.act.agent_instance ? { agentInstance: c.act.agent_instance } : {}) } }
    : { ...base, isDelegated: false };
}

const payerOf = (p: WirePayer): Payer => (p.customer_id ? { customerId: p.customer_id } : { organizationId: p.subject!.id });

/** The vector's snake_case options as the TypeScript SDK takes them. */
function optionsOf(o: Json, onBackgroundError: (err: unknown) => void): RequireAndHoldOptions & { feature?: string; quantity?: string } {
  const line = (l: Json) => ({
    feature: l.feature as string,
    quantity: l.quantity as string,
    ...(l.estimated !== undefined ? { estimated: l.estimated as boolean } : {}),
    ...(l.event_type !== undefined ? { eventType: l.event_type as string } : {}),
    ...(l.properties !== undefined ? { properties: l.properties as Record<string, string> } : {}),
  });
  const call = o.call as { name: string; arguments?: unknown };
  return {
    permission: o.permission as string,
    resource: o.resource as { type: string; id: string },
    transactionId: o.transaction_id as string,
    call: { name: call.name, arguments: call.arguments },
    ...(o.scopes !== undefined ? { scopes: o.scopes as string[] } : {}),
    ...(o.approval !== undefined ? { approval: o.approval as { summary?: string; details?: unknown } } : {}),
    ...(o.customer_id !== undefined ? { customerId: o.customer_id as string } : {}),
    ...(o.deadline_seconds !== undefined ? { deadline: (o.deadline_seconds as number) * 1000 } : {}),
    ...(o.feature !== undefined ? { feature: o.feature as string } : {}),
    ...(o.quantity !== undefined ? { quantity: o.quantity as string } : {}),
    ...(o.event_type !== undefined ? { eventType: o.event_type as string } : {}),
    ...(o.properties !== undefined ? { properties: o.properties as Record<string, string> } : {}),
    lines: ((o.lines as Json[] | undefined) ?? []).map(line),
    ...(o.hold_ttl !== undefined ? { holdTtl: o.hold_ttl as number } : {}),
    ...(o.estimate_margin !== undefined ? { estimateMargin: o.estimate_margin as string } : {}),
    onBackgroundError,
  };
}

/** A fetch that answers the exchanges in order, recording any request it did not expect. */
function scripted(exchanges: Exchange[]) {
  const seen: { method: string; path: string; body: unknown }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as unknown) : undefined;
    seen.push({ method: init?.method ?? "GET", path: url.pathname, body });
    const n = seen.length - 1;
    const want = exchanges[n];
    if (!want || url.origin !== AUTHZ) return Response.json({ error: { code: "unexpected_request" } }, { status: 418 });
    const r = want.response;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { "content-type": "application/json", ...r.headers },
    });
  }) as typeof fetch;
  return { fn, seen };
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

/**
 * What an MCP adapter does for a paid tool in consume mode: the vector's
 * tools/call, sent over the vector's session to a real MCP server whose tool
 * `withToolScopes` maps to the vector's options. The tool's input schema
 * declares only `invoice_id`, so the SDK strips the rest of the arguments
 * from what the handler sees: the call and its `idempotency_key` must be read
 * as sent.
 */
async function callTool(v: Vector, pontive: Pontive): Promise<{ result: ToolResult; ran: boolean }> {
  const o = v.options;
  const principal = resourceServerPrincipalOf(v.principal);
  const rs = createResourceServer({
    issuer: ISSUER,
    resource: principal.audience,
    fetch: (async () => Response.json({}, { status: 418 })) as typeof fetch,
    unlistedTools: "allow",
    logger: { warn: () => {} },
  });
  const approval = o.approval as { summary?: string; details?: unknown } | undefined;
  const server = withToolScopes(new McpServer({ name: "vectors", version: "1.0.0" }), rs, {
    transactions: pontive.transactions,
    logger: { warn: () => {} },
    tools: {
      [v.tool!.name]: {
        permission: o.permission as string,
        resource: o.resource as { type: string; id: string },
        feature: o.feature as string,
        ...(o.quantity !== undefined ? { quantity: o.quantity as string } : {}),
        ...(o.event_type !== undefined ? { eventType: o.event_type as string } : {}),
        ...(o.properties !== undefined ? { properties: () => o.properties as Record<string, string> } : {}),
        ...(o.transaction_id !== undefined ? { transactionId: () => o.transaction_id as string } : {}),
        ...(approval?.summary !== undefined ? { summary: () => approval.summary } : {}),
        ...(approval && "details" in approval ? { details: () => approval.details } : {}),
        ...(o.customer_id !== undefined ? { customerId: () => o.customer_id as string } : {}),
      },
    },
  });
  let ran = false;
  server.registerTool(v.tool!.name, { description: "A vector's tool", inputSchema: { invoice_id: z.string().optional() } }, async () => {
    ran = true;
    return { content: [{ type: "text" as const, text: "done" }] };
  });

  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  if (v.mcp!.session_id !== null) serverSide.sessionId = v.mcp!.session_id;
  const reply = Promise.withResolvers<JSONRPCMessage>();
  client.onmessage = (m) => {
    if ("id" in m && m.id === v.mcp!.request_id) reply.resolve(m);
  };
  await server.connect(serverSide);
  await client.start();
  const authInfo = { token: principal.token, clientId: principal.clientId, scopes: principal.scopes, extra: { principal } };
  await client.send(
    { jsonrpc: "2.0", id: v.mcp!.request_id, method: "tools/call", params: { name: v.tool!.name, arguments: v.tool!.arguments } },
    { authInfo },
  );
  const result = ((await reply.promise) as { result?: ToolResult }).result!;
  await server.close();
  return { result, ran };
}

const KINDS: Record<string, abstract new (...args: never[]) => Error> = {
  insufficient_scope: InsufficientScopeError,
  transaction_id_required: TransactionIdRequiredError,
  authorization_refused: AuthorizationRefusedError,
  approval_required: ApprovalRequiredError,
  approval_denied: ApprovalDeniedError,
  approval: ApprovalError,
  entitlement_refused: EntitlementRefusedError,
  consume_busy: ConsumeBusyError,
  idempotency_key_reused: IdempotencyKeyReusedError,
  idempotency_key_exhausted: IdempotencyKeyExhaustedError,
  authorization_unavailable: AuthorizationUnavailableError,
  entitlement_unavailable: EntitlementUnavailableError,
  api_error: PontiveAPIError,
  // With a message, a CallerError saying it; without, the server's own TypeError, which is no CallerError.
  invalid_request: TypeError,
};

describe("decisions: 56 §6.1 and §6.2's shared vectors", () => {
  it("covers every error kind and every call", () => {
    expect(new Set(Object.keys(FILE.kinds))).toEqual(new Set(Object.keys(KINDS)));
    expect(new Set(FILE.vectors.map((v) => v.error?.kind).filter(Boolean))).toEqual(new Set(Object.keys(KINDS)));
    expect(new Set(FILE.vectors.map((v) => v.call))).toEqual(new Set(["require_and_consume", "require_and_hold", "mcp_tool_call"]));
  });

  it("answers the tool error texts the vectors give", () => {
    const t = FILE.tool_error_texts;
    const text = (err: unknown) => decisionToolError("pay_invoice", err)?.content[0]!.text;
    const want = (why: string) => t.template.replace("{tool}", "pay_invoice").replace("{why}", why);
    const apiError = (Kind: typeof IdempotencyKeyReusedError, code: string) => new Kind(422, new Headers(), { error: { code } });
    expect(text(new TransactionIdRequiredError())).toBe(want(t.transaction_id.transaction_id_required!));
    expect(text(apiError(IdempotencyKeyReusedError, "idempotency_key_reused"))).toBe(want(t.transaction_id.idempotency_key_reused!));
    expect(text(apiError(IdempotencyKeyExhaustedError, "idempotency_key_exhausted"))).toBe(want(t.transaction_id.idempotency_key_exhausted!));
    expect(Object.keys(t.transaction_id)).toHaveLength(3);
    const message = "call again with an invoice_id argument";
    expect(text(new CallerError(message))).toBe(want(t.invalid_request["the caller's to fix"]!.replace("{message}", message)));
    expect(text(new TypeError("pontive: permission is required"))).toBe(want(t.invalid_request["any other error no refusal names"]!));
    expect(text(new Error("the ledger at 10.0.0.7 is locked"))).toBe(want(t.invalid_request["any other error no refusal names"]!));
    expect(Object.keys(t.invalid_request)).toHaveLength(2);
    const a = t.authorization;
    expect(authorizationRefusalText("not_permitted", "subject")).toBe(a["not_permitted, refused_side subject"]);
    expect(authorizationRefusalText("not_permitted", "actor")).toBe(a["not_permitted, refused_side actor"]);
    expect(authorizationRefusalText("not_permitted", "both")).toBe(a["not_permitted, refused_side both"]);
    expect(authorizationRefusalText("not_permitted", null)).toBe(a["not_permitted, no refused_side"]);
    expect(authorizationRefusalText("delegation_inactive", null)).toBe(a.delegation_inactive);
    expect(authorizationRefusalText("outside_organization", null)).toBe(a.outside_organization);
    expect(authorizationRefusalText("revoked", null)).toBe(a["any other reason"]!.replace("{reason}", "revoked"));
  });

  for (const v of FILE.vectors) {
    it(v.name, async () => {
      const exchanges = [...v.exchanges, ...v.background];
      const { fn, seen } = scripted(exchanges);
      const pontive = new Pontive({ secretKey: KEY, fetch: fn, env: {} });
      const { memory } = (pontive.transactions as unknown as { deps: TransactionsDeps }).deps;
      for (const r of v.remembered ?? []) memory.rememberAll(payerOf(r.payer), r.on_unavailable);

      if (v.call === "mcp_tool_call") {
        expect(v.options.call, "an mcp_tool_call's call is its tool's").toBeUndefined();
        const { result, ran } = await callTool(v, pontive);
        await pontive.transactions.flush();
        expect(seen.map(({ method, path }) => ({ method, path }))).toEqual(exchanges.map((e) => ({ method: e.request.method, path: e.request.path })));
        seen.forEach((s, i) => expect(s.body, `request ${i + 1}'s body`).toEqual(exchanges[i]!.request.body));
        if (v.error) {
          expect(ran).toBe(false);
          expect(result.isError).toBe(true);
          expect(result.content[0]!.text).toBe(v.tool_error);
        } else {
          expect(result.isError ?? false).toBe(false);
          expect(ran).toBe(true);
        }
        return;
      }

      const backgroundErrors: unknown[] = [];
      const options = optionsOf(v.options, (err) => backgroundErrors.push(err));
      const principal = principalOf(v.principal);

      let result: unknown;
      let error: unknown;
      try {
        result =
          v.call === "require_and_consume"
            ? await pontive.transactions.requireAndConsume(principal, options as never)
            : await pontive.transactions.requireAndHold(principal, options);
      } catch (err) {
        error = err;
      }
      if (result instanceof HeldCall) {
        if (v.then?.settle) await result.settle(v.then.settle as never);
        if (v.then?.release) await result.release();
      }
      await pontive.transactions.flush();

      // Every request, in order, and no other.
      expect(seen.map(({ method, path }) => ({ method, path }))).toEqual(exchanges.map((e) => ({ method: e.request.method, path: e.request.path })));
      seen.forEach((s, i) => expect(s.body, `request ${i + 1}'s body`).toEqual(exchanges[i]!.request.body));
      expect(backgroundErrors).toEqual([]);

      // What it returns.
      const answer = v.exchanges.at(-1)?.response.body;
      const decision = result instanceof HeldCall ? result.decision : result;
      if (v.returns === null) expect(result).toBeUndefined();
      else expect(decision).toEqual(v.returns === "answer" ? answer : v.returns);
      if (v.hold_id !== undefined) expect((result as HeldCall).holdId).toBe(v.hold_id);

      for (const r of v.remembers ?? []) {
        for (const [feature, value] of Object.entries(r.on_unavailable)) expect(memory.get(payerOf(r.payer), feature)).toBe(value);
      }

      // What it throws.
      if (!v.error) {
        expect(error).toBeUndefined();
        return;
      }
      const e = v.error;
      const kind = KINDS[e.kind as string]!;
      expect(error).toBeInstanceOf(kind);
      if (e.kind === "approval") expect(error).not.toBeInstanceOf(ApprovalRequiredError);
      if (e.kind === "approval") expect(error).not.toBeInstanceOf(ApprovalDeniedError);
      const err = error as Json & { decision?: unknown };
      if (e.refused_by) {
        // A refusal carries the decision it threw for.
        expect(err.decision).toEqual(answer);
        expect((err.decision as Json).refused_by).toBe(e.refused_by);
      }
      if (e.reason !== undefined) expect(error instanceof ApprovalError ? err.code : err.reason).toBe(e.reason);
      if (e.refused_side !== undefined) expect(err.refusedSide).toBe(e.refused_side);
      if (e.scopes !== undefined) expect(err.scopes).toEqual(e.scopes);
      if (e.approval_request_id !== undefined) expect(err.requestId).toBe(e.approval_request_id);
      if (e.approval_url !== undefined) expect(err.approvalUrl).toBe(e.approval_url);
      if (e.retry_after !== undefined) expect(err.retryAfter).toBe(e.retry_after);
      if (e.limit !== undefined) expect(err.limit).toEqual(e.limit);
      if (e.status !== undefined) expect(err.status).toBe(e.status);
      if (e.code !== undefined) expect(err.code).toBe(e.code);
      if (e.kind === "invalid_request") {
        if (e.message !== undefined) {
          expect(error).toBeInstanceOf(CallerError);
          expect(err.message).toBe(e.message);
        } else {
          expect(error).not.toBeInstanceOf(CallerError);
          expect(error).not.toBeInstanceOf(TransactionIdRequiredError);
        }
      }

      // What the middleware answers: null when it passes the error on.
      if ("http" in v) {
        const response = decisionErrorResponse(error, "https://api.acme.com/.well-known/oauth-protected-resource");
        if (!v.http) {
          expect(response).toBeUndefined();
        } else {
          expect(response?.status).toBe(v.http.status);
          const body = (await response!.json()) as { error: string | { code: string; message?: string; limit?: unknown } };
          expect(typeof body.error === "string" ? body.error : body.error.code).toBe(v.http.code);
          if (v.http.message !== undefined) expect((body.error as { message?: string }).message).toBe(v.http.message);
          for (const [name, value] of Object.entries(v.http.headers ?? {})) expect(response!.headers.get(name)).toBe(value);
          if ("limit" in v.http) expect((body.error as { limit?: unknown }).limit).toEqual(v.http.limit);
        }
      }

      // What an MCP tool answers.
      if (v.tool_error !== undefined) expect(decisionToolError("pay_invoice", error)?.content[0]!.text).toBe(v.tool_error);
    });
  }
});
