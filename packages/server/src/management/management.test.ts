import { describe, expect, it } from "vitest";

import {
  ActorLimitConflictError,
  ActorLimitFromPlanError,
  ActorLimitMeasureUnsupportedError,
  ActorLimitNotAllowedError,
  ActorLimitNotEditableError,
  ActorLimitQuotaReachedError,
  ActorLimitTargetInvalidError,
  ConflictError,
  ConsumeBusyError,
  IdempotencyKeyExhaustedError,
  IdempotencyKeyReusedError,
  NotFoundError,
  PermissionDeniedError,
  Pontive,
  PontiveAPIError,
  PontiveConnectionError,
  RateLimitError,
  UnprocessableEntityError,
  secretKeyRegion,
} from "./index";

const KEY = "pontive_sk_sandbox_eu_abcdefghijklmnopqrstuvwxyz012345";
const API = "https://api.test.example";

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body?: string;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** A fetch that records every call and answers with `handle`. */
function fakeFetch(handle: (req: Seen, n: number) => Response | Promise<Response>) {
  const calls: Seen[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const seen: Seen = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" || init?.body instanceof URLSearchParams ? String(init.body) : undefined,
    };
    calls.push(seen);
    return handle(seen, calls.length);
  }) as typeof fetch;
  return { fn, calls };
}

function client(handle: (req: Seen, n: number) => Response | Promise<Response>, extra: object = {}) {
  const f = fakeFetch(handle);
  const pontive = new Pontive({ secretKey: KEY, managementUrl: `${API}/v1`, fetch: f.fn, env: {}, ...extra });
  return { pontive, calls: f.calls };
}

describe("configuration", () => {
  it("takes the region from the secret key, and the authz and ingest hosts beside it", async () => {
    const f = fakeFetch(() => json(200, {}));
    const pontive = new Pontive({ secretKey: KEY, fetch: f.fn, env: {} });
    await pontive.users.get("user_1");
    await pontive.authz.evaluateAccess({});
    await pontive.billing.usage.createEvents([{ event_type: "api_call" }]);
    expect(f.calls.map((c) => c.url.origin + c.url.pathname)).toEqual([
      "https://api.eu.pontive.com/v1/users/user_1",
      "https://authz.eu.pontive.com/access/v1/evaluation",
      "https://ingest.eu.pontive.com/v1/usage/events",
    ]);
    expect(secretKeyRegion("pontive_sk_au_x")).toBe("au");
    expect(secretKeyRegion("pontive_sk_sandbox_us_x")).toBe("us");
    expect(secretKeyRegion("pontive_sk_live_au_x")).toBeUndefined();
    expect(secretKeyRegion("sk_live_x")).toBeUndefined();
  });

  it("falls back to the environment", async () => {
    const f = fakeFetch(() => json(200, {}));
    const pontive = new Pontive({
      fetch: f.fn,
      env: { PONTIVE_SECRET_KEY: "pontive_sk_au_k", PONTIVE_INSTANCE_ID: "ins_1" },
    });
    await pontive.users.get("user_1");
    expect(f.calls[0].url.origin).toBe("https://api.au.pontive.com");
    expect(f.calls[0].headers.get("authorization")).toBe("Bearer pontive_sk_au_k");
    expect(f.calls[0].headers.get("x-pontive-instance-id")).toBe("ins_1");
  });

  it("refuses a missing credential or region", () => {
    expect(() => new Pontive({ env: {} })).toThrow(/no credential/);
    expect(() => new Pontive({ token: "t", env: {} })).toThrow(/no region/);
    expect(() => new Pontive({ clientId: "svc", clientSecret: "s", region: "us", env: {} })).toThrow(/issuer/);
    expect(() => new Pontive({ token: "t", issuer: "https://acme.auth.us.pontive.app", env: {} })).not.toThrow();
  });

  it("refuses a secret key in a browser", () => {
    const g = globalThis as { window?: unknown; document?: unknown };
    g.window = {};
    g.document = {};
    try {
      expect(() => new Pontive({ secretKey: KEY, env: {} })).toThrow(/browser/);
    } finally {
      delete g.window;
      delete g.document;
    }
  });
});

describe("requests", () => {
  it("sends the key, escapes path values and decodes the body", async () => {
    const { pontive, calls } = client(() => json(200, { id: "user_1", email: "a@example.com" }));
    const user = await pontive.users.get("a/b c");
    expect(user.email).toBe("a@example.com");
    expect(calls[0].url.pathname).toBe("/v1/users/a%2Fb%20c");
    expect(calls[0].headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(calls[0].headers.get("user-agent")).toMatch(/^pontive-typescript\//);
    expect(calls[0].headers.get("x-idempotency-key")).toBeNull();
  });

  it("encodes query arrays, booleans and header parameters", async () => {
    const { pontive, calls } = client(() => json(200, { data: [], pagination: { page: 1, total_pages: 1 } }));
    await pontive.organizations.listMembers("org_1", { roles: ["admin", "member"], limit: 5 });
    expect(calls[0].url.search).toBe("?roles=admin&roles=member&limit=5");
    await pontive.users.list({ exclude_any_organization: false });
    expect(calls[1].url.search).toBe("?exclude_any_organization=false");
    await pontive.authn.passwordPolicy.update({ min_length: 12 }, { if_match: '"v3"' });
    expect(calls[2].method).toBe("PATCH");
    expect(calls[2].headers.get("if-match")).toBe('"v3"');
    expect(calls[2].body).toBe('{"min_length":12}');
    expect(calls[2].url.search).toBe("");
  });

  it("retries a 503 with the same idempotency key, honouring Retry-After", async () => {
    const { pontive, calls } = client((_, n) =>
      n < 3 ? json(503, { error: { code: "service_unavailable" } }, { "retry-after": "0" }) : json(201, { id: "cus_1" }),
    );
    const customer = await pontive.billing.customers.create({ name: "Acme" });
    expect(customer.id).toBe("cus_1");
    expect(calls).toHaveLength(3);
    const key = calls[0].headers.get("x-idempotency-key");
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls.map((c) => c.headers.get("x-idempotency-key"))).toEqual([key, key, key]);

    await pontive.billing.customers.create({}, { idempotencyKey: "mine" });
    expect(calls[3].headers.get("x-idempotency-key")).toBe("mine");
  });

  it("retries a POST without a key only on a 429", async () => {
    let status = 500;
    const { pontive, calls } = client(() => json(status, { error: { code: "x" } }, { "retry-after": "0" }));
    await expect(pontive.users.unlock("user_1")).rejects.toBeInstanceOf(PontiveAPIError);
    expect(calls).toHaveLength(1);
    status = 429;
    await expect(pontive.users.unlock("user_1")).rejects.toBeInstanceOf(RateLimitError);
    expect(calls).toHaveLength(4);
    status = 503;
    await expect(pontive.users.get("user_1", { maxRetries: 0 })).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(5);
  });

  it("raises the API's error envelope as a typed error", async () => {
    const { pontive } = client(() =>
      json(
        422,
        {
          error: {
            object: "error",
            type: "validation_error",
            code: "invalid_email",
            message: "not an email",
            param: "email",
            details: [{ field: "email", code: "invalid_email" }],
          },
        },
        { "x-request-id": "req_42" },
      ),
    );
    const err = await pontive.users.create({ email: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityError);
    expect(err).toMatchObject({ status: 422, code: "invalid_email", type: "validation_error", param: "email", requestId: "req_42" });
    expect((err as PontiveAPIError).details).toHaveLength(1);
    expect((err as Error).message).toContain("invalid_email");

    const nf = client(() => json(404, { error: { code: "not_found" } }));
    await expect(nf.pontive.users.get("user_x")).rejects.toBeInstanceOf(NotFoundError);
  });

  // pontive-spec 39, Error Handling: each actor-limit refusal, consume_busy
  // and the two replay refusals are their own class beneath their status's.
  it.each([
    ["actor_limit_conflict", 409, ActorLimitConflictError, ConflictError],
    ["actor_limit_quota_reached", 409, ActorLimitQuotaReachedError, ConflictError],
    ["actor_limit_from_plan", 409, ActorLimitFromPlanError, ConflictError],
    ["actor_limit_not_allowed", 403, ActorLimitNotAllowedError, PermissionDeniedError],
    ["actor_limit_not_editable", 403, ActorLimitNotEditableError, PermissionDeniedError],
    ["actor_limit_target_invalid", 422, ActorLimitTargetInvalidError, UnprocessableEntityError],
    ["actor_limit_measure_unsupported", 422, ActorLimitMeasureUnsupportedError, UnprocessableEntityError],
    ["consume_busy", 429, ConsumeBusyError, RateLimitError],
    ["idempotency_key_reused", 422, IdempotencyKeyReusedError, UnprocessableEntityError],
    ["idempotency_key_exhausted", 422, IdempotencyKeyExhaustedError, UnprocessableEntityError],
  ] as const)("raises %s at %i as its own class", async (code, status, Kind, Parent) => {
    const { pontive } = client(() => json(status, { error: { code, message: code, param: "target.actor_id" } }, { "retry-after": "0" }));
    const err = await pontive.billing.actorLimits.update("alim_1", { allowance: "10" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Kind);
    expect(err).toBeInstanceOf(Parent);
    expect(err).toMatchObject({ status, code, name: Kind.name, param: "target.actor_id" });
  });

  it("keeps a code's class to the status it is documented at", async () => {
    const { pontive } = client(() => json(422, { error: { code: "actor_limit_conflict" } }));
    const err = await pontive.billing.actorLimits.create({ customer_id: "cus_1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityError);
    expect(err).not.toBeInstanceOf(ActorLimitConflictError);
    const odd = client(() => json(409, { error: { code: "constructor" } }));
    await expect(odd.pontive.billing.actorLimits.create({})).rejects.toBeInstanceOf(ConflictError);
  });

  it("names Retry-After on a 429 left after the retries, in seconds", async () => {
    const busy = client(() => json(429, { error: { code: "consume_busy" } }, { "retry-after": "0" }));
    const err = await busy.pontive.billing.entitlements.consume({ customer_id: "cus_1", feature: "f", transaction_id: "tx_1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsumeBusyError);
    expect((err as ConsumeBusyError).retryAfter).toBe(0);
    expect(busy.calls).toHaveLength(3);
    expect(new Set(busy.calls.map((c) => c.body)).size).toBe(1);

    const date = new Date(Date.now() + 30_000).toUTCString();
    const limited = client(() => json(429, { error: { code: "rate_limited" } }, { "retry-after": date }));
    const late = await limited.pontive.users.get("user_1", { maxRetries: 0 }).catch((e: unknown) => e);
    expect(late).toBeInstanceOf(RateLimitError);
    expect(late).not.toBeInstanceOf(ConsumeBusyError);
    expect((late as RateLimitError).retryAfter).toBeGreaterThan(25);
    expect((late as RateLimitError).retryAfter).toBeLessThanOrEqual(30);

    const bare = client(() => json(429, { error: { code: "rate_limited" } }));
    const none = await bare.pontive.users.get("user_1", { maxRetries: 0 }).catch((e: unknown) => e);
    expect((none as RateLimitError).retryAfter).toBeUndefined();
  });

  it("raises a network failure as a connection error", async () => {
    const { pontive } = client(() => {
      throw new TypeError("fetch failed");
    });
    await expect(pontive.users.get("user_1", { maxRetries: 0 })).rejects.toBeInstanceOf(PontiveConnectionError);
  });

  it("exposes the response, for an ETag, and returns files as bytes", async () => {
    const { pontive } = client((req) =>
      req.url.pathname.endsWith("/pdf")
        ? new Response(new TextEncoder().encode("%PDF-1.7"), { headers: { "content-type": "application/pdf" } })
        : json(200, { min_length: 10 }, { etag: '"v7"' }),
    );
    const { data, response } = await pontive.authn.passwordPolicy.get().withResponse();
    expect(data.min_length).toBe(10);
    expect(response.headers.get("etag")).toBe('"v7"');
    const pdf = await pontive.billing.invoices.getPdf("in_1");
    expect(new TextDecoder().decode(pdf)).toBe("%PDF-1.7");
  });

  it("answers void for no content", async () => {
    const { pontive } = client(() => new Response(null, { status: 204 }));
    await expect(pontive.users.delete("user_1")).resolves.toBeUndefined();
  });

  // There is no user billing subject: a subject is an organization or an
  // external id, resolved to its own Customer, with no context organization
  // to act in (pontive-spec 54-personal-organizations.md, D10).
  it("checks and lists entitlements for an organization subject, with no context organization", async () => {
    const { pontive, calls } = client(() => json(200, { object: "entitlement_check", allowed: true }));
    await pontive.billing.entitlements.check({ subject: { type: "organization", id: "org_1" }, feature: "sso" });
    expect(calls[0].url.origin + calls[0].url.pathname).toBe("https://authz.test.example/v1/entitlements/check");
    expect(JSON.parse(calls[0].body!)).toEqual({ subject: { type: "organization", id: "org_1" }, feature: "sso" });
    await pontive.billing.entitlements.get({ subject_type: "organization", subject_id: "org_1" });
    expect(calls[1].url.search).toBe("?subject_type=organization&subject_id=org_1");

    // @ts-expect-error context_organization_id is gone with the user subject.
    await pontive.billing.entitlements.check({ subject: { type: "organization", id: "org_1" }, context_organization_id: "org_1", feature: "sso" });
    // @ts-expect-error context_organization_id is gone with the user subject.
    await pontive.billing.entitlements.get({ subject_type: "organization", subject_id: "org_1", context_organization_id: "org_1" });
  });
});

describe("paging", () => {
  it("walks pages with for await, and awaits to the first page", async () => {
    const { pontive, calls } = client((req) => {
      const page = req.url.searchParams.get("page");
      return page === "2"
        ? json(200, { data: [{ id: "user_3" }], pagination: { page: 2, total_pages: 2 } })
        : json(200, { data: [{ id: "user_1" }, { id: "user_2" }], pagination: { page: 1, total_pages: 2 } });
    });
    const ids: string[] = [];
    for await (const user of pontive.users.list({ limit: 2 })) ids.push(user.id!);
    expect(ids).toEqual(["user_1", "user_2", "user_3"]);
    expect(calls.map((c) => c.url.search)).toEqual(["?limit=2", "?limit=2&page=2"]);

    const first = await pontive.users.list();
    expect(first.data.map((u) => u.id)).toEqual(["user_1", "user_2"]);
    expect(first.hasNextPage()).toBe(true);
    const second = await first.nextPage();
    expect(second.hasNextPage()).toBe(false);
  });

  it("walks cursors", async () => {
    const { pontive, calls } = client((req) =>
      req.url.searchParams.get("after") === "c1"
        ? json(200, { data: [{ id: "b" }], next_cursor: "" })
        : json(200, { data: [{ id: "a" }], next_cursor: "c1" }),
    );
    const ids: unknown[] = [];
    for await (const entry of pontive.logs.listAuditLogs({ action: ["user.*"] })) ids.push(entry.id);
    expect(ids).toEqual(["a", "b"]);
    expect(calls[1].url.search).toBe("?action=user.*&after=c1");
  });
});

describe("the signed-in user", () => {
  it("calls pontive.me on the issuer's auth domain with the me token", async () => {
    const f = fakeFetch(() => json(200, { id: "user_1" }));
    const pontive = new Pontive({ token: "me-token", issuer: "https://login.acme.com/", fetch: f.fn, env: {} });
    await pontive.me.get();
    expect(f.calls[0].url.href).toBe("https://login.acme.com/v1/me");
    expect(f.calls[0].headers.get("authorization")).toBe("Bearer me-token");
    await expect(pontive.users.get("user_1")).rejects.toThrow(/no region/);
    const { pontive: keyed } = client(() => json(200, {}));
    await expect(keyed.me.get()).rejects.toThrow(/issuer/);
  });
});

describe("client credentials", () => {
  it("exchanges them for the management audience and exchanges again after a 401", async () => {
    const issuer = "https://acme.auth.us.pontive.app";
    let issued = 0;
    const forms: URLSearchParams[] = [];
    let apiCalls = 0;
    const f = fakeFetch(async (req) => {
      if (req.url.pathname === "/.well-known/openid-configuration") {
        return json(200, { issuer, token_endpoint: `${issuer}/oauth2/token`, jwks_uri: `${issuer}/jwks`, authorization_endpoint: `${issuer}/a` });
      }
      if (req.url.pathname === "/oauth2/token") {
        forms.push(new URLSearchParams(req.body));
        issued++;
        return json(200, { access_token: `tok${issued}`, token_type: "Bearer", expires_in: 3600 });
      }
      apiCalls++;
      if (req.headers.get("authorization") === "Bearer tok1" && apiCalls > 1) return json(401, { error: { code: "invalid_token" } });
      return json(200, { id: "user_1" });
    });
    const pontive = new Pontive({ clientId: "sa_1", clientSecret: "s", issuer, fetch: f.fn, env: {} });
    await pontive.users.get("user_1");
    await pontive.users.get("user_1");
    expect(issued).toBe(2);
    expect(forms[0].get("grant_type")).toBe("client_credentials");
    expect(forms[0].get("resource")).toBe("https://api.us.pontive.com");
    const auths = f.calls.filter((c) => c.url.hostname === "api.us.pontive.com").map((c) => c.headers.get("authorization"));
    expect(auths).toEqual(["Bearer tok1", "Bearer tok1", "Bearer tok2"]);
  });
});
