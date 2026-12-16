import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ApprovalDeniedError, ApprovalError, ApprovalRequiredError } from "../approval";
import {
  AuthorizationRefusedError,
  AuthorizationUnavailableError,
  ConsumeBusyError,
  decisionErrorResponse,
  decisionToolError,
  EntitlementRefusedError,
  EntitlementUnavailableError,
  HeldCall,
  InsufficientScopeError,
  Pontive,
  PontiveAPIError,
  TransactionIdRequiredError,
  type DecisionPrincipal,
  type RequireAndHoldOptions,
} from "../management";
import type { DecisionsDeps } from "./decisions";
import type { Payer } from "./availability";

/**
 * pontive-spec 56 §6.1's shared vectors: the contract pontive-python and
 * pontive-go copy byte for byte. Each vector is run against a Pontive client
 * whose fetch answers the vector's exchanges, in order, and nothing else.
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
  call: "require_and_consume" | "require_and_hold";
  principal: string;
  options: Json;
  remembered?: { payer: WirePayer; on_unavailable: Record<string, string> }[];
  exchanges: Exchange[];
  then?: { settle?: Json[]; release?: boolean };
  background: Exchange[];
  returns: "answer" | Json | null;
  hold_id?: string | null;
  remembers?: { payer: WirePayer; on_unavailable: Record<string, string> }[];
  error: Json | null;
  http?: { status: number; code: string; headers?: Record<string, string>; limit?: unknown } | null;
  tool_error?: string;
}

interface Vectors {
  principals: Record<string, { token: string; claims: Json }>;
  vectors: Vector[];
}

const FILE: Vectors = JSON.parse(readFileSync(new URL("./testdata/decision-vectors.json", import.meta.url), "utf8")) as Vectors;
const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";
const AUTHZ = "https://authz.us.pontive.com";

/** The principal the resource-server middleware verifies from the vector's token and claims. */
function principalOf(name: string): DecisionPrincipal {
  const { token, claims } = FILE.principals[name]!;
  const c = claims as { sub: string; org_id?: string; scope?: string; act?: { sub: string; agent_instance?: string } };
  return {
    sub: c.sub,
    ...(c.org_id ? { orgId: c.org_id } : {}),
    ...(c.act ? { actor: { sub: c.act.sub, ...(c.act.agent_instance ? { agentInstance: c.act.agent_instance } : {}) } } : {}),
    token,
    scopes: (c.scope ?? "").split(" ").filter(Boolean),
  };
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
  return {
    permission: o.permission as string,
    resource: o.resource as { type: string; id: string },
    transactionId: o.transaction_id as string,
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

const KINDS: Record<string, abstract new (...args: never[]) => Error> = {
  insufficient_scope: InsufficientScopeError,
  transaction_id_required: TransactionIdRequiredError,
  authorization_refused: AuthorizationRefusedError,
  approval_required: ApprovalRequiredError,
  approval_denied: ApprovalDeniedError,
  approval: ApprovalError,
  entitlement_refused: EntitlementRefusedError,
  consume_busy: ConsumeBusyError,
  authorization_unavailable: AuthorizationUnavailableError,
  entitlement_unavailable: EntitlementUnavailableError,
  api_error: PontiveAPIError,
};

describe("decisions: 56 §6.1's shared vectors", () => {
  it("covers every error kind and both calls", () => {
    expect(new Set(FILE.vectors.map((v) => v.error?.kind).filter(Boolean))).toEqual(new Set(Object.keys(KINDS)));
    expect(new Set(FILE.vectors.map((v) => v.call))).toEqual(new Set(["require_and_consume", "require_and_hold"]));
  });

  for (const v of FILE.vectors) {
    it(v.name, async () => {
      const exchanges = [...v.exchanges, ...v.background];
      const { fn, seen } = scripted(exchanges);
      const pontive = new Pontive({ secretKey: KEY, fetch: fn, env: {} });
      const { memory } = (pontive.decisions as unknown as { deps: DecisionsDeps }).deps;
      for (const r of v.remembered ?? []) memory.rememberAll(payerOf(r.payer), r.on_unavailable);
      const backgroundErrors: unknown[] = [];
      const options = optionsOf(v.options, (err) => backgroundErrors.push(err));
      const principal = principalOf(v.principal);

      let result: unknown;
      let error: unknown;
      try {
        result =
          v.call === "require_and_consume"
            ? await pontive.decisions.requireAndConsume(principal, options as never)
            : await pontive.decisions.requireAndHold(principal, options);
      } catch (err) {
        error = err;
      }
      if (result instanceof HeldCall) {
        if (v.then?.settle) await result.settle(v.then.settle as never);
        if (v.then?.release) await result.release();
      }
      await pontive.decisions.flush();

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

      // What the middleware answers.
      const response = decisionErrorResponse(error, "https://api.acme.com/.well-known/oauth-protected-resource");
      if (!v.http) {
        expect(response).toBeUndefined();
      } else {
        expect(response?.status).toBe(v.http.status);
        const body = (await response!.json()) as { error: string | { code: string; limit?: unknown } };
        expect(typeof body.error === "string" ? body.error : body.error.code).toBe(v.http.code);
        for (const [name, value] of Object.entries(v.http.headers ?? {})) expect(response!.headers.get(name)).toBe(value);
        if ("limit" in v.http) expect((body.error as { limit?: unknown }).limit).toEqual(v.http.limit);
      }

      // What an MCP tool answers.
      if (v.tool_error !== undefined) expect(decisionToolError("pay_invoice", error)?.content[0]!.text).toBe(v.tool_error);
    });
  }
});
