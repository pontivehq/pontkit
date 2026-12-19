import { afterEach, describe, expect, it, vi } from "vitest";

import { ConsumeBusyError, EntitlementUnavailableError, Pontive, PontiveAPIError, PontiveConnectionError } from "../management";
import { OnUnavailableMemory } from "./availability";
import { BackgroundQueue, FinalError } from "./background";
import { callDigest } from "./call";
import type { DecisionPrincipal, TransactionsDeps } from "./transactions";

const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";

const principal: DecisionPrincipal = {
  sub: "user_alice",
  orgId: "org_acme",
  actor: { sub: "agt_research", agentInstance: "pod-7f3" },
  token: "delegated-token",
  scopes: ["invoices:pay"],
};

type Seen = { method: string; path: string; body?: Record<string, unknown> };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** A Pontive client whose fetch is `answer`, every request recorded. */
function client(answer: (seen: Seen, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const s: Seen = {
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    };
    seen.push(s);
    return answer(s, seen.length);
  }) as typeof fetch;
  const pontive = new Pontive({ secretKey: KEY, fetch: fetchFn, env: {} });
  const deps = (pontive.transactions as unknown as { deps: TransactionsDeps }).deps;
  return { pontive, seen, memory: deps.memory };
}

const allowed = (entitlement: Record<string, unknown> | null) => ({
  object: "decision",
  allowed: true,
  refused_by: null,
  reason: null,
  transaction_id: "tx_1",
  authorization: { allowed: true, reason: null, refused_side: null, approval_request: null, retry_after: null },
  entitlement,
});

const consumption = { object: "entitlement_consumption", allowed: true, reason: null, event_id: "usage_1", replayed: false, warnings: [], on_unavailable: "allow" };
const held = (holdId: string) => ({
  object: "entitlement_hold",
  allowed: true,
  reason: null,
  feature: null,
  limit: null,
  hold: { hold_id: holdId, status: "held", expires_at: new Date(Date.now() + 600_000).toISOString(), lines: [] },
  near_limit: false,
  replayed: false,
  warnings: [],
  on_unavailable: { llm_output_tokens: "allow" },
});
const unavailable = (allowedByAuthz = true) =>
  json(503, {
    error: {
      type: "internal_error",
      code: "entitlement_unavailable",
      message: "billing-svc did not answer after authorization answered",
      details: [
        { field: "authorization.allowed", message: String(allowedByAuthz) },
        ...(allowedByAuthz ? [] : [{ field: "authorization.reason", message: "approval_required" }]),
      ],
    },
  });

afterEach(() => {
  vi.useRealTimers();
});

describe("requireAndConsume", () => {
  it("always asks, even for a permission the token's claims list (pontive-spec 56 D8)", async () => {
    const { pontive, seen } = client(() => json(200, allowed(consumption)));
    const withClaims = { ...principal, permissions: ["invoice_pay"] } as DecisionPrincipal;
    await pontive.transactions.requireAndConsume(withClaims, {
      permission: "invoice_pay",
      resource: { type: "invoice", id: "res_inv42" },
      feature: "ai_credits",
      quantity: 12,
      transactionId: "tx_1",
      call: { name: "pay_invoice" },
    });
    expect(seen.map((s) => s.path)).toEqual(["/v1/transactions/authorize"]);
    expect(seen[0]!.body).toMatchObject({ token: "delegated-token", mode: "consume", quantity: "12" });
  });

  it("names the API the token was verified for as audience, and none without one (58 §12 finding 2)", async () => {
    const { pontive, seen } = client(() => json(200, allowed(consumption)));
    const options = { permission: "p", resource: { type: "t", id: "i" }, feature: "f", transactionId: "tx_1", call: { name: "pay_invoice" } };
    await pontive.transactions.requireAndConsume({ ...principal, audience: "https://api.acme.com/mcp" }, options);
    await pontive.transactions.requireAndConsume(principal, options);
    expect(seen[0]!.body!.audience).toBe("https://api.acme.com/mcp");
    expect(seen[1]!.body).not.toHaveProperty("audience");
  });

  it("sends the call's digest as call_digest on every decision, and needs a call (58 §12 finding 1)", async () => {
    const { pontive, seen } = client((s) => json(200, allowed(s.body?.mode === "hold" ? held("hold_1") : consumption)));
    const call = { name: "pay_invoice", arguments: { invoice_id: "INV-0042", idempotency_key: "k1" } };
    const options = { permission: "p", resource: { type: "t", id: "i" }, transactionId: "tx_1" };
    await pontive.transactions.requireAndConsume(principal, { ...options, feature: "f", call });
    await pontive.transactions.requireAndHold(principal, { ...options, call: { name: "summarize" }, lines: [{ feature: "f", quantity: 1 }] });
    expect(seen.map((s) => s.body!.call_digest)).toEqual([await callDigest(call), await callDigest({ name: "summarize", arguments: {} })]);
    await expect(pontive.transactions.requireAndConsume(principal, { ...options, feature: "f" } as never)).rejects.toThrow("call.name is required");
    await expect(pontive.transactions.requireAndConsume(principal, { ...options, feature: "f", call: { name: "" } })).rejects.toThrow(
      "call.name is required",
    );
    expect(seen).toHaveLength(2);
  });

  it("does not retry a consume_busy itself past the deadline, and passes other 429s through untried", async () => {
    const { pontive, seen } = client(() => json(429, { error: { code: "rate_limited", message: "slow down" } }, { "retry-after": "0" }));
    const err = await pontive.transactions
      .requireAndConsume(principal, { permission: "p", resource: { type: "t", id: "i" }, feature: "f", transactionId: "tx_1", call: { name: "pay_invoice" } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PontiveAPIError);
    expect(err).not.toBeInstanceOf(ConsumeBusyError);
    expect(seen).toHaveLength(1);
  });

  it("is refused when billing is down on a gated call, even with the feature remembered allow", async () => {
    const { pontive, memory, seen } = client(() => unavailable(false));
    memory.remember({ organizationId: "org_acme" }, "f", "allow");
    await expect(
      pontive.transactions.requireAndConsume(principal, { permission: "p", resource: { type: "t", id: "i" }, feature: "f", transactionId: "tx_1", call: { name: "pay_invoice" } }),
    ).rejects.toBeInstanceOf(EntitlementUnavailableError);
    await pontive.transactions.flush();
    expect(seen).toHaveLength(1);
  });

  it("goes ahead on what fromToken last saw, and reports a record-only consume billing refuses once it answers", async () => {
    let billingUp = true;
    const { pontive, seen } = client((s) => {
      if (s.path === "/v1/entitlements/check") return json(200, { allowed: true, value: "500", warnings: [], on_unavailable: "allow" });
      if (s.path === "/v1/transactions/authorize") return unavailable();
      billingUp = !billingUp;
      // A record-only consume decides nothing: only validation refuses it.
      return billingUp
        ? json(422, { error: { type: "validation_error", code: "schema_mismatch", message: "the event does not fit its schema" } })
        : json(503, { error: { code: "service_unavailable", message: "down" } });
    });
    // A check through fromToken feeds the memory the decision reads.
    await pontive.entitlements.fromToken(principal).check({ feature: "ai_credits" });
    const errors: unknown[] = [];
    const d = await pontive.transactions.requireAndConsume(principal, {
      permission: "p",
      resource: { type: "t", id: "i" },
      feature: "ai_credits",
      transactionId: "tx_1",
      call: { name: "pay_invoice" },
      onBackgroundError: (err, call) => errors.push([err, call]),
    });
    expect(d).toMatchObject({ allowed: true, entitlement: null, entitlement_unavailable: true });
    await pontive.transactions.flush();
    // Retried after the 503, with the same transaction id, then refused: reported, not thrown.
    const consumes = seen.filter((s) => s.path === "/v1/entitlements/consume");
    expect(consumes).toHaveLength(2);
    expect(consumes[1]!.body).toEqual(consumes[0]!.body);
    expect(consumes[0]!.body).toMatchObject({
      subject: { type: "organization", id: "org_acme" },
      transaction_id: "tx_1",
      record_only: true,
      // The decision's call, which billing compares with a consume that did land.
      call_digest: await callDigest({ name: "pay_invoice" }),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject([{ code: "schema_mismatch", status: 422 }, { kind: "record_only", transactionId: "tx_1" }]);
  });
});

describe("requireAndHold's handle", () => {
  const hold = { permission: "p", resource: { type: "t", id: "i" }, transactionId: "tx_1", call: { name: "summarize" }, lines: [{ feature: "llm_output_tokens", quantity: 1024 }] };

  it("settles once, off the response path, retrying the settle until billing answers", async () => {
    let settles = 0;
    const { pontive, seen } = client((s) => {
      if (s.path === "/v1/transactions/authorize") return json(200, allowed(held("hold_1")));
      settles++;
      return settles === 1 ? json(503, { error: { code: "service_unavailable" } }) : json(200, { object: "hold_settlement", event_ids: ["usage_1"] });
    });
    const handle = await pontive.transactions.requireAndHold(principal, hold);
    expect(handle.holdId).toBe("hold_1");
    expect(handle.closed).toBe(false);
    const first = handle.settle([{ feature: "llm_output_tokens", quantity: 301 }]);
    expect(handle.settle([{ feature: "llm_output_tokens", quantity: 999 }])).toBe(first);
    expect(handle.release()).toBe(first);
    await first;
    expect(handle.closed).toBe(true);
    const sent = seen.filter((s) => s.path.endsWith("/settle"));
    expect(sent.map((s) => s.body)).toEqual([
      { lines: [{ feature: "llm_output_tokens", quantity: "301" }] },
      { lines: [{ feature: "llm_output_tokens", quantity: "301" }] },
    ]);
    expect(seen.some((s) => s.path.endsWith("/release"))).toBe(false);
  });

  it("warns when a settle is given up, and never rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { pontive } = client((s) =>
      s.path === "/v1/transactions/authorize" ? json(200, allowed(held("hold_1"))) : json(409, { error: { code: "hold_closed", message: "the hold expired" } }),
    );
    const handle = await pontive.transactions.requireAndHold(principal, hold);
    await expect(handle.settle([{ feature: "llm_output_tokens", quantity: 1 }])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain("hold hold_1");
    warn.mockRestore();
  });

  it("makes a replay that named no hold again with the call's digest, then settles it", async () => {
    const { pontive, seen } = client((s) => {
      if (s.path === "/v1/transactions/authorize") return json(200, allowed({ ...held("hold_1"), hold: null, replayed: true }));
      if (s.path === "/v1/entitlements/holds") return json(200, held("hold_1"));
      return json(200, { object: "hold_settlement", event_ids: ["usage_1"] });
    });
    const handle = await pontive.transactions.requireAndHold(principal, hold);
    expect(handle.holdId).toBeNull();
    await handle.settle([{ feature: "llm_output_tokens", quantity: 301 }]);
    expect(seen.map((s) => s.path)).toEqual(["/v1/transactions/authorize", "/v1/entitlements/holds", "/v1/entitlements/holds/hold_1/settle"]);
    expect(seen[1]!.body).toMatchObject({ transaction_id: "tx_1", call_digest: await callDigest({ name: "summarize" }) });
    expect(seen[1]!.body!.call_digest).toBe(seen[0]!.body!.call_digest);
  });

  it("is refused before asking when lines are missing", async () => {
    const { pontive, seen } = client(() => json(500, {}));
    await expect(pontive.transactions.requireAndHold(principal, { ...hold, lines: [] })).rejects.toThrow("lines are required");
    expect(seen).toEqual([]);
  });
});

describe("the background queue", () => {
  const busy = () => new PontiveAPIError(503, new Headers(), { error: { code: "service_unavailable" } });

  it("retries an answerless or 5xx attempt with backoff, and stops at its deadline", async () => {
    let now = 0;
    const waits: number[] = [];
    const queue = new BackgroundQueue({
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    const onError = vi.fn();
    let attempts = 0;
    await queue.add({
      key: "k",
      until: 5_000,
      onError,
      attempt: async () => {
        attempts++;
        throw attempts % 2 ? busy() : new PontiveConnectionError("no answer");
      },
    });
    expect(attempts).toBeGreaterThan(2);
    expect(waits.every((w) => w > 0)).toBe(true);
    expect(now).toBeLessThanOrEqual(5_000);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("reports a final answer at once, and runs a key once while it is in flight", async () => {
    const queue = new BackgroundQueue({ sleep: async () => {} });
    const onError = vi.fn();
    let attempts = 0;
    const job = {
      key: "settle:hold_1",
      until: Date.now() + 60_000,
      onError,
      attempt: async () => {
        attempts++;
        throw new FinalError(new PontiveAPIError(400, new Headers(), { error: { code: "invalid_request" } }));
      },
    };
    const first = queue.add(job);
    expect(queue.add(job)).toBe(first);
    await queue.flush();
    expect(attempts).toBe(1);
    expect(onError.mock.calls[0]![0]).toMatchObject({ status: 400 });
  });

  it("refuses new jobs once closed", async () => {
    const queue = new BackgroundQueue();
    await queue.close();
    const onError = vi.fn();
    const attempt = vi.fn(async () => {});
    await queue.add({ key: "k", until: Date.now() + 1000, onError, attempt });
    expect(attempt).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });
});

describe("the on_unavailable memory", () => {
  it("is per Customer and feature, keeps the last value, and ignores null", () => {
    const memory = new OnUnavailableMemory();
    const acme = { organizationId: "org_acme" };
    memory.remember(acme, "f", "allow");
    memory.remember(acme, "f", null);
    expect(memory.get(acme, "f")).toBe("allow");
    memory.remember(acme, "f", "deny");
    expect(memory.allows(acme, ["f"])).toBe(false);
    memory.rememberAll(acme, { f: "allow", g: "allow" });
    expect(memory.allows(acme, ["f", "g"])).toBe(true);
    expect(memory.allows(acme, ["f", "h"])).toBe(false);
    expect(memory.allows({ customerId: "cus_acme" }, ["f"])).toBe(false);
    expect(memory.allows(undefined, ["f"])).toBe(false);
    expect(memory.allows(acme, [])).toBe(false);
  });

  it("forgets the oldest entry past 10,000", () => {
    const memory = new OnUnavailableMemory();
    for (let i = 0; i <= 10_000; i++) memory.remember({ customerId: `cus_${i}` }, "f", "allow");
    expect(memory.get({ customerId: "cus_0" }, "f")).toBeUndefined();
    expect(memory.get({ customerId: "cus_10000" }, "f")).toBe("allow");
  });
});
