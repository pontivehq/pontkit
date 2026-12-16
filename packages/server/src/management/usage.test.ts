import { readFileSync } from "node:fs";

import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { resetOidcCaches } from "../oidc";
import { BearerError, createResourceServer } from "../resource-server";
import {
  actorLimitReached,
  ConsumeBusyError,
  CustomerUnresolvedError,
  InternalServerError,
  meteredLimit,
  Pontive,
  UsageEventRejectedError,
  type CheckMyEntitlementResponse,
  type TokenPrincipal,
  type UsageAttribution,
} from "./index";

const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";
const INGEST = "https://ingest.us.pontive.com/v1/usage/events";
const AUTHZ = "https://authz.us.pontive.com";
const ORG_CUSTOMER = "cus_acme";

interface Seen {
  method: string;
  url: URL;
  body?: string;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const accepted = (n: number) => json(202, { object: "ingest_result", accepted: n, duplicates: 0, rejected: 0, results: [] });

/**
 * The management API as `fromToken` meets it: the paying Customer lookup, ingest, check and consume.
 * `customers` maps an organization to its Customer; one it lacks is customer_not_found.
 */
function api(
  options: {
    customers?: Record<string, string>;
    ingest?: (events: Record<string, unknown>[], n: number) => Response;
    decision?: (path: string, body: Record<string, unknown>, n: number) => Response;
    lookup?: (orgId: string, n: number) => Response | undefined;
  } = {},
) {
  const calls: Seen[] = [];
  const counts = { ingest: 0, lookup: 0, decision: 0 };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const seen: Seen = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(seen);
    const href = seen.url.origin + seen.url.pathname;
    if (href === INGEST) {
      const events = JSON.parse(seen.body!) as Record<string, unknown>[];
      return options.ingest ? options.ingest(events, ++counts.ingest) : accepted(events.length);
    }
    if (href === `${AUTHZ}/v1/entitlements/customer`) {
      const orgId = seen.url.searchParams.get("subject_id")!;
      const custom = options.lookup?.(orgId, ++counts.lookup);
      if (custom) return custom;
      const customerId = (options.customers ?? { org_acme: ORG_CUSTOMER })[orgId];
      return customerId
        ? json(200, { object: "entitlement_customer", customer_id: customerId, status: "active" })
        : json(404, { error: { type: "not_found", code: "customer_not_found", message: "no Customer" } });
    }
    if (href === `${AUTHZ}/v1/entitlements/check` || href === `${AUTHZ}/v1/entitlements/consume`) {
      const body = JSON.parse(seen.body!) as Record<string, unknown>;
      // Billing resolves an organization subject to its Customer inside the call.
      const subject = body.subject as { type?: string; id?: string } | undefined;
      if (subject?.type === "organization" && !(options.customers ?? { org_acme: ORG_CUSTOMER })[subject.id!]) {
        return json(404, { error: { type: "not_found", code: "customer_not_found", message: "no Customer" } });
      }
      if (options.decision) return options.decision(seen.url.pathname, body, ++counts.decision);
      return json(200, { allowed: true, value: "100", reason: "", warnings: [] });
    }
    return json(404, { error: { code: "not_found" } });
  }) as typeof fetch;

  const pontive = new Pontive({ secretKey: KEY, fetch: fetchFn, env: {} });
  const of = (path: string) => calls.filter((c) => c.url.pathname === path);
  return {
    pontive,
    calls,
    ingested: () => of("/v1/usage/events").map((c) => JSON.parse(c.body!) as Record<string, unknown>[]),
    lookups: () => of("/v1/entitlements/customer").map((c) => Object.fromEntries(c.url.searchParams)),
    decisions: (path: "check" | "consume") =>
      of(`/v1/entitlements/${path}`).map((c) => JSON.parse(c.body!) as Record<string, unknown>),
  };
}

/** The four attribution fields as the vectors write them: the API's JSON, `null` for a field left unset. */
function attributionOf(body: Record<string, unknown>) {
  return {
    actor: body.actor ?? null,
    on_behalf_of: body.on_behalf_of ?? null,
    third_party_client_id: body.third_party_client_id ?? null,
    via: body.via ?? null,
  };
}

function wire(a: UsageAttribution) {
  return attributionOf({
    actor: a.actor,
    on_behalf_of: a.onBehalfOf,
    third_party_client_id: a.thirdPartyClientId,
    via: a.via,
  });
}

afterEach(() => {
  vi.useRealTimers();
});

// --- pontive-spec 33-metering.md, SDK, Shared vectors ---------------------------------------------

interface Vector {
  name: string;
  row: number | null;
  claims: Record<string, unknown>;
  options: { customer_id?: string };
  attribution: Record<string, unknown>;
  customer: "org" | "option" | "unresolved";
}

/** 33's Shared vectors block, copied as it stands: the three SDKs' contract. */
const VECTORS = (
  JSON.parse(readFileSync(new URL("./testdata/from-token-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] }
).vectors;

const ISSUER = "https://acme.auth.us.pontive.app";
const RESOURCE = "https://mcp.acme.com/mcp";
let signingKey: { privateKey: CryptoKey; jwk: JWK };

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } };
});

/** The principal the resource-server middleware builds from a token with these claims, or its refusal. */
async function verified(claims: Record<string, unknown>) {
  resetOidcCaches();
  const rs = createResourceServer({
    issuer: ISSUER,
    resource: RESOURCE,
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
      if (url === `${ISSUER}/jwks`) return Response.json({ keys: [signingKey.jwk] });
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
    logger: { warn: () => {} },
  });
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ aud: RESOURCE, exp: now + 600, iat: now, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .sign(signingKey.privateKey);
  try {
    return await rs.verifyToken(token);
  } catch (err) {
    if (err instanceof BearerError) return err;
    throw err;
  }
}

/**
 * The principal for a vector: the middleware's own. It refuses a subject or
 * an actor outside the table, so for those (row null) the principal is read
 * from the claims as the middleware reads them, without the refusal.
 */
async function principalFor(v: Vector): Promise<TokenPrincipal> {
  const p = await verified(v.claims);
  if (!(p instanceof BearerError)) return p;
  expect(v.row, `the middleware refused a token in the table: ${p.message}`).toBeNull();
  const c = v.claims as {
    sub: string;
    org_id?: string;
    agent_instance?: string;
    act?: { sub: string; agent_instance?: string };
    third_party_client?: { id: string };
  };
  return {
    sub: c.sub,
    ...(c.org_id ? { orgId: c.org_id } : {}),
    ...(c.sub.startsWith("agt_") && c.agent_instance ? { agentInstance: c.agent_instance } : {}),
    ...(c.act ? { actor: { sub: c.act.sub, ...(c.act.agent_instance ? { agentInstance: c.act.agent_instance } : {}) } } : {}),
    ...(c.third_party_client ? { thirdPartyClient: c.third_party_client } : {}),
  };
}

describe("fromToken: 33's shared vectors", () => {
  it("has the 14 vectors, every row of the table among them", () => {
    expect(VECTORS).toHaveLength(14);
    expect(new Set(VECTORS.map((v) => v.row))).toEqual(new Set([1, 2, 3, 4, 5, 6, null]));
  });

  for (const v of VECTORS) {
    describe(v.name, () => {
      const options = v.options.customer_id ? { customerId: v.options.customer_id } : {};
      const orgId = v.claims.org_id as string | undefined;
      const payer = v.customer === "org" ? ORG_CUSTOMER : v.options.customer_id;

      it("attributes and bills usage as the vector says", async () => {
        const { pontive, ingested, lookups } = api();
        const usage = pontive.usage.fromToken(await principalFor(v), options);
        expect(wire(usage.attribution)).toEqual(v.attribution);

        const tracked = usage.track({ transactionId: "tx_1", eventType: "llm_completion", properties: { model: "m" } });
        await pontive.usage.flush();

        if (v.customer === "unresolved") {
          await expect(tracked).rejects.toBeInstanceOf(CustomerUnresolvedError);
          await expect(tracked).rejects.toMatchObject({ code: "customer_unresolved" });
          expect(ingested()).toEqual([]);
        } else {
          await expect(tracked).resolves.toEqual({ status: "accepted", warnings: [] });
          const [[event]] = ingested();
          expect(attributionOf(event!)).toEqual(v.attribution);
          expect(event).toMatchObject({ customer_id: payer, transaction_id: "tx_1", event_type: "llm_completion" });
          if ((v.attribution.actor as { instance?: string } | null)?.instance === undefined) {
            expect((event!.actor as Record<string, unknown> | undefined) ?? {}).not.toHaveProperty("instance");
          }
        }
        expect(lookups()).toEqual(
          v.customer === "option" || !orgId ? [] : [{ subject_type: "organization", subject_id: orgId }],
        );
      });

      it("attributes and bills a check and a consume as the vector says", async () => {
        const { pontive, decisions, lookups } = api();
        const entitlements = pontive.entitlements.fromToken(await principalFor(v), options);
        expect(wire(entitlements.attribution)).toEqual(v.attribution);

        const check = entitlements.check({ feature: "ai_credits", quantity: 2 });
        const consume = entitlements.consume({ feature: "ai_credits", quantity: 2, transactionId: "tx_1" });

        if (v.customer === "unresolved") {
          await expect(check).rejects.toBeInstanceOf(CustomerUnresolvedError);
          await expect(consume).rejects.toBeInstanceOf(CustomerUnresolvedError);
          expect([...decisions("check"), ...decisions("consume")]).toEqual([]);
          return;
        }
        await expect(check).resolves.toMatchObject({ allowed: true, warnings: [] });
        await expect(consume).resolves.toMatchObject({ allowed: true });
        const [checked] = decisions("check");
        const [consumed] = decisions("consume");
        expect(attributionOf(checked!)).toEqual(v.attribution);
        expect(attributionOf(consumed!)).toEqual(v.attribution);
        // The organization is named as subject, which billing resolves in the same call; a Customer named is customer_id.
        const paidBy = v.customer === "org" ? { subject: { type: "organization", id: orgId } } : { customer_id: payer };
        for (const body of [checked, consumed]) {
          expect(body).toMatchObject({ ...paidBy, feature: "ai_credits", quantity: "2" });
          expect(body).not.toHaveProperty(v.customer === "org" ? "customer_id" : "subject");
        }
        expect(consumed).toMatchObject({ transaction_id: "tx_1" });
        // No Customer lookup comes first.
        expect(lookups()).toEqual([]);
      });

      if (v.customer === "org") {
        it("is customer_unresolved, with nothing sent, when the organization has no Customer", async () => {
          const { pontive, ingested, decisions } = api({ customers: {} });
          const principal = await principalFor(v);
          const tracked = pontive.usage.fromToken(principal, options).track({ transactionId: "tx_1", eventType: "e" });
          await pontive.usage.flush();
          await expect(tracked).rejects.toEqual(new CustomerUnresolvedError(orgId));
          // Billing answers customer_not_found for the subject, the same refusal.
          await expect(pontive.entitlements.fromToken(principal, options).check({ feature: "f" })).rejects.toEqual(
            new CustomerUnresolvedError(orgId),
          );
          await expect(
            pontive.entitlements.fromToken(principal, options).consume({ feature: "f", transactionId: "tx_1" }),
          ).rejects.toEqual(new CustomerUnresolvedError(orgId));
          expect(ingested()).toEqual([]);
          expect(decisions("check")).toHaveLength(1);
          expect(decisions("consume")).toHaveLength(1);
        });
      }
    });
  }
});

// --- the paying Customer ----------------------------------------------------------------------------

describe("the paying Customer", () => {
  const user: TokenPrincipal = { sub: "user_alice", orgId: "org_acme" };

  it("is looked up once per organization and cached, concurrent calls sharing the request", async () => {
    const { pontive, lookups } = api({ customers: { org_acme: "cus_acme", org_globex: "cus_globex" } });
    const results = await Promise.all([
      pontive.usage.fromToken(user).customerId(),
      pontive.usage.fromToken(user).customerId(),
      pontive.entitlements.fromToken(user).customerId(),
      pontive.usage.fromToken({ sub: "agt_a", orgId: "org_globex" }).customerId(),
    ]);
    expect(results).toEqual(["cus_acme", "cus_acme", "cus_acme", "cus_globex"]);
    await pontive.usage.fromToken(user).customerId();
    expect(lookups()).toEqual([
      { subject_type: "organization", subject_id: "org_acme" },
      { subject_type: "organization", subject_id: "org_globex" },
    ]);
  });

  it("asks again after five minutes", async () => {
    vi.useFakeTimers();
    const { pontive, lookups } = api();
    await pontive.usage.fromToken(user).customerId();
    vi.advanceTimersByTime(5 * 60_000 - 1);
    await pontive.usage.fromToken(user).customerId();
    expect(lookups()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await pontive.usage.fromToken(user).customerId();
    expect(lookups()).toHaveLength(2);
  });

  it("remembers an organization without a Customer for 30 seconds only, since one may be created", async () => {
    vi.useFakeTimers();
    const customers: Record<string, string> = {};
    const { pontive, lookups } = api({ customers });
    await expect(pontive.usage.fromToken(user).customerId()).rejects.toBeInstanceOf(CustomerUnresolvedError);
    await expect(pontive.usage.fromToken(user).customerId()).rejects.toBeInstanceOf(CustomerUnresolvedError);
    expect(lookups()).toHaveLength(1);
    customers.org_acme = "cus_new";
    vi.advanceTimersByTime(30_000);
    await expect(pontive.usage.fromToken(user).customerId()).resolves.toBe("cus_new");
    expect(lookups()).toHaveLength(2);
  });

  it("caches no failure: an error other than customer_not_found reaches the caller", async () => {
    const { pontive, lookups, ingested } = api({
      lookup: (_org, n) => (n === 1 ? json(403, { error: { code: "permission_denied", message: "decision needed" } }) : undefined),
    });
    const first = pontive.usage.fromToken(user).track({ transactionId: "tx_1", eventType: "e" });
    await expect(first).rejects.toMatchObject({ status: 403, code: "permission_denied" });
    await expect(pontive.usage.fromToken(user).customerId()).resolves.toBe(ORG_CUSTOMER);
    expect(lookups()).toHaveLength(2);
    await pontive.usage.flush();
    expect(ingested()).toEqual([]);
  });

  it("is the customerId passed, which wins over the token's organization, with no lookup", async () => {
    const { pontive, lookups } = api();
    await expect(pontive.usage.fromToken(user, { customerId: "cus_globex" }).customerId()).resolves.toBe("cus_globex");
    expect(lookups()).toEqual([]);
  });
});

// --- batching ---------------------------------------------------------------------------------------

const event = (i: number) => ({ transactionId: `tx_${i}`, customerId: "cus_1", eventType: "api_call" });

describe("track: batching", () => {
  it("sends a batch a second after its first event, all at once", async () => {
    vi.useFakeTimers();
    const { pontive, ingested } = api();
    const tracked = [0, 1, 2].map((i) => pontive.usage.track(event(i)));
    await vi.advanceTimersByTimeAsync(999);
    expect(ingested()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ingested().map((b) => b.map((e) => e.transaction_id))).toEqual([["tx_0", "tx_1", "tx_2"]]);
    await expect(Promise.all(tracked)).resolves.toHaveLength(3);
  });

  it("sends 500 events at once, and starts the next batch with the 501st", async () => {
    vi.useFakeTimers();
    const { pontive, ingested } = api();
    const tracked = Array.from({ length: 501 }, (_, i) => pontive.usage.track(event(i)));
    await vi.advanceTimersByTimeAsync(0);
    expect(ingested().map((b) => b.length)).toEqual([500]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ingested().map((b) => b.length)).toEqual([500, 1]);
    expect(ingested()[1]![0]!.transaction_id).toBe("tx_500");
    await Promise.all(tracked);
  });

  it("keeps a batch under ingest's 1 MiB body", async () => {
    const { pontive, ingested, calls } = api();
    const big = "x".repeat(300_000);
    const tracked = [0, 1, 2, 3, 4].map((i) => pontive.usage.track({ ...event(i), properties: { a: big } }));
    await pontive.usage.flush();
    await Promise.all(tracked);
    expect(ingested().map((b) => b.length)).toEqual([3, 2]);
    for (const c of calls) expect(new TextEncoder().encode(c.body!).length).toBeLessThanOrEqual(1 << 20);
  });

  it("sends an event as the API's JSON: the timestamp when tracked, the attribution given", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T09:41:07.000Z") });
    const { pontive, ingested } = api();
    const tracked = pontive.usage.track({
      ...event(1),
      properties: { model: "gpt-5", input_tokens: 1830, cached: false },
      actor: { type: "agent", id: "agt_research", instance: "pod-7f3" },
      onBehalfOf: { type: "user", id: "user_alice" },
    });
    pontive.usage.track({ ...event(2), timestamp: new Date("2026-12-14T00:00:00Z") });
    await vi.advanceTimersByTimeAsync(1000);
    await tracked;
    expect(ingested()).toEqual([
      [
        {
          transaction_id: "tx_1",
          event_type: "api_call",
          timestamp: "2026-12-15T09:41:07.000Z",
          actor: { type: "agent", id: "agt_research", instance: "pod-7f3" },
          on_behalf_of: { type: "user", id: "user_alice" },
          properties: { model: "gpt-5", input_tokens: 1830, cached: false },
          customer_id: "cus_1",
        },
        { transaction_id: "tx_2", event_type: "api_call", timestamp: "2026-12-14T00:00:00.000Z", customer_id: "cus_1" },
      ],
    ]);
  });

  it("answers each event from ingest's results: accepted, duplicate, or rejected alone", async () => {
    const { pontive } = api({
      ingest: () =>
        json(202, {
          object: "ingest_result",
          accepted: 2,
          duplicates: 1,
          rejected: 1,
          results: [
            { index: 1, status: "duplicate", id: "usage_dup" },
            { index: 2, status: "rejected", code: "customer_not_found", message: "no such Customer" },
            {
              index: 3,
              status: "accepted",
              id: "usage_warned",
              warnings: [{ code: "invalid_actor", property: "via" }],
            },
          ],
        }),
    });
    const tracked = [0, 1, 2, 3].map((i) => pontive.usage.track(event(i)));
    await pontive.usage.flush();
    const [a, b, c, d] = await Promise.allSettled(tracked);
    expect(a).toEqual({ status: "fulfilled", value: { status: "accepted", warnings: [] } });
    expect(b).toEqual({ status: "fulfilled", value: { status: "duplicate", id: "usage_dup", warnings: [] } });
    expect(c.status).toBe("rejected");
    const rejected = (c as PromiseRejectedResult).reason as UsageEventRejectedError;
    expect(rejected).toBeInstanceOf(UsageEventRejectedError);
    expect(rejected).toMatchObject({ code: "customer_not_found", transactionId: "tx_2" });
    expect(d).toEqual({
      status: "fulfilled",
      value: { status: "accepted", id: "usage_warned", warnings: [{ code: "invalid_actor", property: "via" }] },
    });
  });

  it("refuses an event without a transaction id or event type before sending anything", async () => {
    const { pontive, ingested } = api();
    await expect(pontive.usage.track({ ...event(1), transactionId: "" })).rejects.toThrow("transactionId is required");
    await expect(pontive.usage.track({ ...event(1), eventType: "" })).rejects.toThrow("eventType is required");
    await expect(pontive.usage.track({ ...event(1), customerId: "" })).rejects.toThrow("customerId is required");
    await expect(
      pontive.usage.fromToken({ sub: "user_a", orgId: "org_acme" }).track({ transactionId: "", eventType: "e" }),
    ).rejects.toThrow("transactionId is required");
    await pontive.usage.flush();
    expect(ingested()).toEqual([]);
  });

  it("never turns an event nobody awaits into an unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { pontive } = api({ customers: {} });
      void pontive.usage.fromToken({ sub: "user_a" }).track({ transactionId: "tx_1", eventType: "e" });
      void pontive.usage.track({ ...event(1), transactionId: "" });
      await pontive.usage.flush();
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("track: flush and shutdown", () => {
  it("close sends what is queued at once, events still finding their Customer included, then refuses more", async () => {
    vi.useFakeTimers();
    let answer!: () => void;
    const lookupHeld = new Promise<void>((r) => (answer = r));
    const { pontive, ingested } = api();
    const slowLookup = pontive.usage.fromToken({ sub: "user_a", orgId: "org_acme" });
    // The lookup answers only when the test says so.
    const originalCustomerId = slowLookup.customerId.bind(slowLookup);
    slowLookup.customerId = async () => {
      await lookupHeld;
      return originalCustomerId();
    };

    const direct = pontive.usage.track(event(1));
    const viaToken = slowLookup.track({ transactionId: "tx_token", eventType: "e" });
    const closed = pontive.usage.close();
    expect(() => pontive.usage.track(event(2))).not.toThrow();
    await expect(pontive.usage.track(event(2))).rejects.toThrow("usage is closed");

    answer();
    await closed;
    expect(ingested().flat().map((e) => e.transaction_id).sort()).toEqual(["tx_1", "tx_token"]);
    await expect(direct).resolves.toMatchObject({ status: "accepted" });
    await expect(viaToken).resolves.toMatchObject({ status: "accepted" });
  });

  it("flush sends at once and leaves the client open", async () => {
    vi.useFakeTimers();
    const { pontive, ingested } = api();
    void pontive.usage.track(event(1));
    await pontive.usage.flush();
    expect(ingested()).toHaveLength(1);
    void pontive.usage.track(event(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ingested()).toHaveLength(2);
  });
});

describe("track: retries", () => {
  it("retries a 429 and a 5xx with the same transaction ids, honouring Retry-After", async () => {
    vi.useFakeTimers();
    const { pontive, calls } = api({
      ingest: (events, n) =>
        n === 1
          ? json(503, { error: { code: "service_unavailable" } }, { "retry-after": "2" })
          : n === 2
            ? json(429, { error: { code: "rate_limit_error" } }, { "retry-after": "3" })
            : accepted(events.length),
    });
    const tracked = [1, 2, 3].map((i) => pontive.usage.track(event(i)));
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(3);
    await expect(Promise.all(tracked)).resolves.toHaveLength(3);

    const bodies = calls.map((c) => c.body);
    expect(new Set(bodies).size).toBe(1);
    expect((JSON.parse(bodies[0]!) as { transaction_id: string }[]).map((e) => e.transaction_id)).toEqual([
      "tx_1",
      "tx_2",
      "tx_3",
    ]);
  });

  it("rejects every event of a batch whose retries are spent, so the caller can send them again", async () => {
    const { pontive, calls } = api({
      ingest: () => json(500, { error: { code: "internal_error" } }, { "retry-after": "0" }),
    });
    const tracked = [1, 2].map((i) => pontive.usage.track(event(i)));
    await pontive.usage.flush();
    for (const t of tracked) await expect(t).rejects.toBeInstanceOf(InternalServerError);
    expect(calls).toHaveLength(3);
  });
});

// --- entitlements -----------------------------------------------------------------------------------

describe("entitlements.fromToken", () => {
  const delegated: TokenPrincipal = {
    sub: "user_alice",
    orgId: "org_acme",
    actor: { sub: "agt_research", agentInstance: "pod-7f3" },
  };

  it("retries a 429 consume_busy after its Retry-After, with the same transaction id", async () => {
    vi.useFakeTimers();
    const { pontive, decisions } = api({
      decision: (_path, _body, n) =>
        n === 1
          ? json(429, { error: { type: "rate_limit_error", code: "consume_busy", message: "busy" } }, { "retry-after": "2" })
          : json(200, { allowed: true, replayed: false, event_id: "usage_1", warnings: [] }),
    });
    const consumed = pontive.entitlements
      .fromToken(delegated)
      .consume({ feature: "ai_credits", quantity: 12, transactionId: "req_1", eventType: "llm_completion", properties: { model: "m" } });
    await vi.advanceTimersByTimeAsync(1999);
    expect(decisions("consume")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(consumed).resolves.toMatchObject({ allowed: true, event_id: "usage_1" });
    const [first, retry] = decisions("consume");
    expect(retry).toEqual(first);
    expect(first).toEqual({
      subject: { type: "organization", id: "org_acme" },
      feature: "ai_credits",
      transaction_id: "req_1",
      quantity: "12",
      event_type: "llm_completion",
      properties: { model: "m" },
      actor: { type: "agent", id: "agt_research", instance: "pod-7f3" },
      on_behalf_of: { type: "user", id: "user_alice" },
    });
  });

  it("rejects with ConsumeBusyError, its Retry-After named, once consume_busy outlasts the retries", async () => {
    const { pontive, decisions } = api({
      decision: () => json(429, { error: { type: "rate_limit_error", code: "consume_busy", message: "busy" } }, { "retry-after": "0" }),
    });
    const err = await pontive.entitlements
      .fromToken(delegated)
      .consume({ feature: "ai_credits", transactionId: "req_1" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsumeBusyError);
    expect(err).toMatchObject({ status: 429, code: "consume_busy", retryAfter: 0 });
    expect(decisions("consume")).toHaveLength(3);
    expect(new Set(decisions("consume").map((b) => b.transaction_id))).toEqual(new Set(["req_1"]));
  });

  // pontive-spec 39, Actor limits, Decision: on actor_limit_reached the
  // decision's limit is the actor limit that refused, not the feature's.
  const refused = {
    actor_limit_id: "alim_01",
    source: "customer",
    target: { type: "actor", actor_type: "agent", actor_id: "agt_research", per: null },
    counts: null,
    measure: { feature: "ai_credits", pricing_unit: null },
    allowance: "100",
    used: "96",
  };
  const metered = {
    allowance: "1000",
    used: "12",
    remaining: "988",
    limit: "hard",
    overage: "block",
    meter_id: "mtr_1",
    period_start: "2026-12-01T00:00:00Z",
    period_end: "2027-01-01T00:00:00Z",
  };

  it("types an actor limit's denial: its limit is the actor limit that refused", async () => {
    const { pontive } = api({
      decision: (path) =>
        json(200, {
          object: path.endsWith("consume") ? "entitlement_consumption" : "entitlement_check",
          allowed: false,
          value: "1000",
          reason: "actor_limit_reached",
          limit: refused,
          warnings: [],
          ...(path.endsWith("consume") ? { event_id: null, replayed: false } : {}),
        }),
    });
    const e = pontive.entitlements.fromToken(delegated);
    for (const d of [await e.check({ feature: "ai_credits", quantity: 5 }), await e.consume({ feature: "ai_credits", quantity: 5, transactionId: "req_1" })]) {
      expect(d.allowed).toBe(false);
      if (d.reason !== "actor_limit_reached") throw new Error("expected actor_limit_reached");
      // Narrowed by reason: no cast.
      expect(d.limit.actor_limit_id).toBe("alim_01");
      expect(d.limit.source).toBe("customer");
      expect(d.limit.target).toMatchObject({ type: "actor", actor_type: "agent", actor_id: "agt_research" });
      expect(d.limit.used).toBe("96");
      expect(actorLimitReached(d)).toEqual(refused);
      expect(meteredLimit(d)).toBeNull();
    }
  });

  it("types any other answer's limit as the metered feature's, or null", async () => {
    let answer: Record<string, unknown> = { allowed: true, value: "1000", reason: null, limit: metered, warnings: [] };
    const { pontive } = api({ decision: () => json(200, { object: "entitlement_check", ...answer }) });
    const e = pontive.entitlements.fromToken(delegated);

    const allowed = await e.check({ feature: "ai_credits" });
    expect(allowed.reason).toBeNull();
    if (allowed.reason === "actor_limit_reached") throw new Error("not an actor limit's denial");
    expect(allowed.limit?.remaining).toBe("988");
    expect(meteredLimit(allowed)).toEqual(metered);
    expect(actorLimitReached(allowed)).toBeNull();

    answer = { allowed: false, value: "1000", reason: "allowance_exhausted", limit: { ...metered, remaining: "0" }, warnings: [] };
    const exhausted = await e.check({ feature: "ai_credits" });
    expect(meteredLimit(exhausted)?.remaining).toBe("0");
    expect(actorLimitReached(exhausted)).toBeNull();

    answer = { allowed: true, value: true, reason: null, limit: null, warnings: [] };
    const flag = await e.check({ feature: "sso" });
    expect(meteredLimit(flag)).toBeNull();
    expect(actorLimitReached(flag)).toBeNull();
  });

  it("reads the actor limit off the generated check, consume and the end user's check alike", async () => {
    const denial = { allowed: false, value: "1000", reason: "actor_limit_reached", limit: refused, warnings: [] };
    const { pontive } = api({ decision: () => json(200, denial) });
    const byCustomer = await pontive.billing.entitlements.check({ customer_id: "cus_1", feature: "ai_credits", actor: { type: "agent", id: "agt_research" } });
    expect(actorLimitReached(byCustomer)?.actor_limit_id).toBe("alim_01");
    const consumed = await pontive.billing.entitlements.consume({ customer_id: "cus_1", feature: "ai_credits", transaction_id: "tx_1" });
    expect(actorLimitReached(consumed)?.allowance).toBe("100");
    // The end user's check answers the same shape.
    const mine = { ...denial, object: "entitlement_check" } as unknown as CheckMyEntitlementResponse;
    expect(actorLimitReached(mine)?.source).toBe("customer");
  });

  it("answers a check's warnings and a denial as the API does", async () => {
    const warnings = [{ code: "invalid_actor", property: "actor.instance" }];
    const { pontive } = api({
      decision: () => json(200, { allowed: false, reason: "allowance_exhausted", value: "100", warnings }),
    });
    await expect(pontive.entitlements.fromToken(delegated).check({ feature: "ai_credits" })).resolves.toEqual({
      allowed: false,
      reason: "allowance_exhausted",
      value: "100",
      warnings,
    });
  });

  it("sends a quantity as a decimal string, and none when unset", async () => {
    const { pontive, decisions } = api();
    const e = pontive.entitlements.fromToken(delegated);
    await e.check({ feature: "f" });
    await e.check({ feature: "f", quantity: 0.0000001 });
    await e.check({ feature: "f", quantity: "0.5" });
    expect(decisions("check").map((b) => b.quantity)).toEqual([undefined, "0.0000001", "0.5"]);
    await expect(e.check({ feature: "f", quantity: Number.NaN })).rejects.toThrow("finite");
    await expect(e.consume({ feature: "f", transactionId: "" })).rejects.toThrow("transactionId is required");
  });
});
