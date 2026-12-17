import { beforeEach, describe, expect, it } from "vitest";

import {
  ApprovalDeniedError,
  ApprovalError,
  ApprovalRequiredError,
  AuthorizationError,
  authzUrlFor,
  createAuthorizationClient,
  DEFAULT_FILTER_THRESHOLD,
  ListingTooLargeError,
  managementAudience,
  MAX_BATCH_ITEMS,
  type AccessibleResource,
  type TokenPrincipal,
} from "./authorization";
import { resetOidcCaches } from "./oidc";
import type { Principal } from "./resource-server";

const MGMT = "https://api.us.pontive.com";
const AUTHZ = "https://authz.us.pontive.com";
const ISSUER = "https://acme.auth.us.pontive.app";
const AUDIENCE = "https://api.acme.com/mcp";

const user: Principal = {
  sub: "user_u",
  kind: "user",
  clientId: "app_1",
  orgId: "org_a",
  roles: ["editor"],
  permissions: [],
  approvalPermissions: [],
  scopes: ["files:read", "files:write"],
  approvalScopes: [],
  isDelegated: false,
  token: "user-token",
  audience: AUDIENCE,
  claims: {},
};

const delegated: Principal = {
  sub: "user_u",
  kind: "user",
  clientId: "agt_g",
  orgId: "org_a",
  roles: [],
  permissions: [],
  approvalPermissions: [],
  scopes: ["files:read", "files:write"],
  approvalScopes: [],
  isDelegated: true,
  actor: { sub: "agt_g", kind: "agent", agentInstance: "run-1" },
  token: "delegated-token",
  audience: AUDIENCE,
  claims: {},
};

const conduit: Principal = { ...user, actor: { sub: "sa_api", kind: "service_account" } };

type Call = { method: string; url: string; auth: string | null; body?: Record<string, unknown> };

class FakeManagement {
  calls: Call[] = [];
  tokenRequests: URLSearchParams[] = [];
  /** The answer for each request; defaults to an allow. */
  answer: (call: Call) => Response = (call) => {
    if (call.url.endsWith("/evaluations")) {
      const evaluations = (call.body?.evaluations as unknown[]) ?? [];
      return Response.json({ evaluations: evaluations.map(() => ({ decision: true, ...this.context(call) })) });
    }
    if (call.url.endsWith("/search/resource")) {
      return Response.json({
        results: [{ type: "doc", id: "res_1", properties: { name: "D1", roles: ["viewer"] } }],
        page: { next_token: "", count: 1, total: 1 },
      });
    }
    return Response.json({ decision: true, ...this.context(call) });
  };
  /** A decision's context: the verified principal, for a check by token. */
  context = (call: Call) => (byToken(call) ? { context: { principal: this.echo } } : {});
  echo: TokenPrincipal = { sub: "user_u", act: { sub: "agt_g" }, aud: ["https://files"], scope: "files:read", org_id: "org_a" };

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({ issuer: ISSUER, token_endpoint: `${ISSUER}/oauth2/token`, jwks_uri: `${ISSUER}/jwks` });
    }
    if (url === `${ISSUER}/oauth2/token`) {
      this.tokenRequests.push(new URLSearchParams(init?.body as URLSearchParams));
      return Response.json({ access_token: "mgmt-token", token_type: "Bearer", expires_in: 600 });
    }
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: new Headers(init?.headers).get("authorization"),
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    };
    this.calls.push(call);
    return this.answer(call);
  };
}

const byToken = (call: Call) => (call.body?.subject as { type?: string } | undefined)?.type === "token";

let mgmt: FakeManagement;
const client = (credential: Parameters<typeof createAuthorizationClient>[0]["credential"] = "sk_test") =>
  createAuthorizationClient({ managementUrl: `${MGMT}/`, issuer: ISSUER, credential, fetch: mgmt.fetch });

beforeEach(() => {
  resetOidcCaches();
  mgmt = new FakeManagement();
});

const doc = { type: "doc", id: "res_1" };

describe("check", () => {
  it("checks an undelegated principal by subject, an AuthZEN evaluation on the authz host", async () => {
    expect(await client().check(user, "doc:write", doc)).toBe(true);
    expect(mgmt.calls).toEqual([
      {
        method: "POST",
        url: `${AUTHZ}/access/v1/evaluation`,
        auth: "Bearer sk_test",
        body: { subject: { type: "user", id: "user_u" }, action: { name: "doc:write" }, resource: { type: "doc", id: "res_1" } },
      },
    ]);
  });

  it("checks a service-account conduit as its subject", async () => {
    await client().check(conduit, "doc:write", doc);
    expect(mgmt.calls[0]!.body).toMatchObject({ subject: { type: "user", id: "user_u" } });
  });

  it("checks a service account as itself", async () => {
    await client().check({ ...user, sub: "sa_s", kind: "service_account" }, "doc:write", doc);
    expect(mgmt.calls[0]!.body).toMatchObject({ subject: { type: "service_account", id: "sa_s" } });
  });

  it("checks a delegated principal by token and never names the user (S81)", async () => {
    expect(await client().check(delegated, "doc:write", doc)).toBe(true);
    const body = mgmt.calls[0]!.body!;
    expect(body).toEqual({
      subject: { type: "token", id: "delegated-token", properties: { audience: AUDIENCE } },
      action: { name: "doc:write" },
      resource: { type: "doc", id: "res_1" },
    });
    expect(JSON.stringify(body)).not.toContain("user_u");
  });

  it("names the API the token was verified for as subject.properties.audience, and none without one (58 §12 finding 2)", async () => {
    await client().check(delegated, "doc:write", doc);
    expect(mgmt.calls[0]!.body!.subject).toEqual({ type: "token", id: "delegated-token", properties: { audience: AUDIENCE } });
    await client().check({ ...delegated, audience: "" }, "doc:write", doc);
    expect(mgmt.calls[1]!.body!.subject).toEqual({ type: "token", id: "delegated-token" });
  });

  it("asks an explicit authz host, or the management origin when it has no api. label", async () => {
    await createAuthorizationClient({ managementUrl: MGMT, authzUrl: "https://pdp.example.test/", credential: "sk", fetch: mgmt.fetch }).check(user, "doc:read", doc);
    await createAuthorizationClient({ managementUrl: "http://localhost:9091", credential: "sk", fetch: mgmt.fetch }).check(user, "doc:read", doc);
    expect(mgmt.calls.map((c) => c.url)).toEqual(["https://pdp.example.test/access/v1/evaluation", "http://localhost:9091/access/v1/evaluation"]);
    expect(authzUrlFor("https://api.eu.pontive-dev.com/")).toBe("https://authz.eu.pontive-dev.com");
  });

  it("reads managementUrl with a /v1, /mgmt or /mgmt/v1 suffix as the bare origin", async () => {
    for (const suffix of ["/v1", "/v1/", "/mgmt", "/mgmt/v1"]) {
      await createAuthorizationClient({
        managementUrl: `${MGMT}${suffix}`,
        issuer: ISSUER,
        credential: { clientId: "sa_1", clientSecret: "s" },
        fetch: mgmt.fetch,
      }).check(user, "doc:read", doc);
    }
    expect(mgmt.calls.map((c) => c.url)).toEqual(Array(4).fill(`${AUTHZ}/access/v1/evaluation`));
    expect(mgmt.tokenRequests.map((r) => r.get("resource"))).toEqual(Array(4).fill(MGMT));
    expect(authzUrlFor(`${MGMT}/v1`)).toBe(AUTHZ);
    expect(authzUrlFor("https://API.us.pontive.com/mgmt/v1?x=1")).toBe(AUTHZ);
    expect(authzUrlFor("http://localhost:9091/v1")).toBe("http://localhost:9091");
    expect(authzUrlFor("https://gw.acme.test/pontive/v1")).toBe("https://gw.acme.test/pontive");
  });

  it("passes the server's denial through", async () => {
    mgmt.answer = () => Response.json({ decision: false, context: { principal: mgmt.echo } });
    expect(await client().check(delegated, "doc:write", doc)).toBe(false);
  });

  it("holds a delegated answer to the scopes Pontive echoes, not the ones the handler assumed", async () => {
    // The echoed principal carries files:read only.
    expect(await client().check(delegated, "doc:read", doc, { scopes: ["files:read"] })).toBe(true);
    expect(await client().check(delegated, "doc:write", doc, { scopes: ["files:write"] })).toBe(false);
  });

  it("holds an undelegated answer to the token's own scopes", async () => {
    expect(await client().check(user, "doc:write", doc, { scopes: ["files:write"] })).toBe(true);
    expect(await client().check(user, "doc:admin", doc, { scopes: ["files:admin"] })).toBe(false);
  });

  it("tests the scopes first: a token without them is refused with nothing asked (pontive-spec 56 D7)", async () => {
    expect(await client().check(user, "doc:admin", doc, { scopes: ["files:admin"] })).toBe(false);
    expect(await client().check(delegated, "doc:admin", doc, { scopes: ["files:read", "files:admin"] })).toBe(false);
    expect(mgmt.calls).toEqual([]);
  });

  it("throws invalid_token as an AuthorizationError, not a denial", async () => {
    mgmt.answer = () => Response.json({ error: "invalid_token", error_description: "the token expired" }, { status: 400 });
    const err = await client()
      .check(delegated, "doc:write", doc)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthorizationError);
    expect(err).toMatchObject({ status: 400, code: "invalid_token", message: "the token expired" });
  });

  it("reads a management-API error's code", async () => {
    mgmt.answer = () => Response.json({ code: "forbidden", message: "needs sys:authz:check" }, { status: 403 });
    await expect(client().check(user, "doc:write", doc)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  // management-api's envelope: { error: { code, message, … } }.
  it.each([
    [400, "invalid_token"],
    [400, "actor_invalid"],
    [400, "delegated_permission_required"],
    [403, "actor_refused"],
  ])("surfaces a management-API envelope's %s %s as the code", async (status, code) => {
    mgmt.answer = () =>
      Response.json({ error: { object: "error", type: "invalid_request_error", code, message: `refused: ${code}` } }, { status });
    await expect(client().check(delegated, "doc:write", doc)).rejects.toMatchObject({ status, code, message: `refused: ${code}` });
  });

  it("throws an unreachable authz host as authz_unavailable, never a decision", async () => {
    mgmt.answer = () => {
      throw new TypeError("fetch failed");
    };
    const err = await client()
      .check(user, "doc:read", doc)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthorizationError);
    expect(err).toMatchObject({ status: 503, code: "authz_unavailable" });
    await expect(client().checkBatch(user, [{ permission: "doc:read", resource: doc }])).rejects.toMatchObject({ code: "authz_unavailable" });
  });

  it("keeps the status when the refusal has no JSON body", async () => {
    mgmt.answer = () => new Response("bad gateway", { status: 502 });
    await expect(client().check(user, "doc:write", doc)).rejects.toMatchObject({ status: 502, code: undefined });
  });

  it("exchanges client credentials once for a management token", async () => {
    const c = client({ clientId: "sa_rs", clientSecret: "s3cret" });
    await c.check(user, "doc:read", doc);
    await c.check(user, "doc:read", doc);
    expect(mgmt.tokenRequests).toHaveLength(1);
    expect(mgmt.tokenRequests[0]!.get("grant_type")).toBe("client_credentials");
    expect(mgmt.tokenRequests[0]!.get("resource")).toBe(MGMT);
    expect(mgmt.calls.map((c) => c.auth)).toEqual(["Bearer mgmt-token", "Bearer mgmt-token"]);
  });

  it("takes a credential function", async () => {
    await client(() => Promise.resolve("from-fn")).check(user, "doc:read", doc);
    expect(mgmt.calls[0]!.auth).toBe("Bearer from-fn");
  });
});

describe("checkBatch", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ permission: "doc:read", resource: { type: "doc", id: `res_${i}` } }));

  it("sends a delegated batch by token, in chunks of 100, answering in order", async () => {
    mgmt.answer = (call) => {
      const evs = call.body!.evaluations as { resource: { id: string } }[];
      return Response.json({
        evaluations: evs.map((e) => ({ decision: Number(e.resource.id.slice(4)) % 2 === 0, context: { principal: mgmt.echo } })),
      });
    };
    const out = await client().checkBatch(delegated, items(MAX_BATCH_ITEMS + 5));
    expect(out).toHaveLength(105);
    expect(out.slice(0, 4)).toEqual([true, false, true, false]);
    expect(out[104]).toBe(true);
    expect(mgmt.calls.map((c) => c.url)).toEqual([`${AUTHZ}/access/v1/evaluations`, `${AUTHZ}/access/v1/evaluations`]);
    expect((mgmt.calls[0]!.body!.evaluations as unknown[]).length).toBe(100);
    expect((mgmt.calls[1]!.body!.evaluations as unknown[]).length).toBe(5);
    for (const c of mgmt.calls) {
      expect(c.body).toHaveProperty("subject", { type: "token", id: "delegated-token", properties: { audience: AUDIENCE } });
    }
  });

  it("sends an undelegated batch by subject, every evaluation answered", async () => {
    expect(await client().checkBatch(user, items(2))).toEqual([true, true]);
    expect(mgmt.calls[0]!.body).toEqual({
      subject: { type: "user", id: "user_u" },
      evaluations: [
        { action: { name: "doc:read" }, resource: { type: "doc", id: "res_0" } },
        { action: { name: "doc:read" }, resource: { type: "doc", id: "res_1" } },
      ],
      options: { evaluations_semantic: "execute_all" },
    });
  });

  it("denies every item without a required scope", async () => {
    expect(await client().checkBatch(delegated, items(3), { scopes: ["files:write"] })).toEqual([false, false, false]);
  });

  it("denies every item, asking nothing, when the token lacks a required scope (pontive-spec 56 D7)", async () => {
    expect(await client().checkBatch(delegated, items(3), { scopes: ["files:admin"] })).toEqual([false, false, false]);
    expect(mgmt.calls).toEqual([]);
  });

  it("asks nothing for no items", async () => {
    expect(await client().checkBatch(user, [])).toEqual([]);
    expect(mgmt.calls).toEqual([]);
  });

  it("refuses an answer that does not cover every item", async () => {
    mgmt.answer = () => Response.json({ evaluations: [{ decision: true }] });
    await expect(client().checkBatch(user, items(2))).rejects.toBeInstanceOf(AuthorizationError);
  });
});

describe("listAccessible", () => {
  it("lists a delegated principal's reach by token, an AuthZEN resource search, never in the URL", async () => {
    const page = await client().listAccessible(delegated, { resourceType: "doc", permission: "doc:read", pageToken: "2", limit: 10 });
    expect(page.data).toEqual([{ id: "res_1", resource_type: "doc", name: "D1", roles: ["viewer"] }]);
    expect(page.total).toBe(1);
    expect(page.nextPageToken).toBeUndefined();

    const call = mgmt.calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${AUTHZ}/access/v1/search/resource`);
    expect(call.url).not.toContain("delegated-token");
    expect(call.body).toEqual({
      subject: { type: "token", id: "delegated-token", properties: { audience: AUDIENCE } },
      action: { name: "doc:read" },
      resource: { type: "doc" },
      page: { token: "2", limit: 10 },
    });
  });

  it("lists an undelegated principal by subject, its organization in context", async () => {
    mgmt.answer = () => Response.json({ results: [{ type: "doc", id: "res_1", properties: {} }], page: { next_token: "2", count: 1, total: 30 } });
    const page = await client().listAccessible(user, { resourceType: "doc", organizationId: "org_a" });
    expect(mgmt.calls[0]!.body).toEqual({ subject: { type: "user", id: "user_u" }, resource: { type: "doc" }, context: { organization_id: "org_a" } });
    expect(page).toEqual({ data: [{ id: "res_1", resource_type: "doc", name: "", roles: [] }], nextPageToken: "2", total: 30 });
  });

  it("needs a permission for a delegated principal, before asking", async () => {
    await expect(client().listAccessible(delegated, { resourceType: "doc" })).rejects.toMatchObject({
      status: 400,
      code: "delegated_permission_required",
    });
    expect(mgmt.calls).toEqual([]);
  });

  it("returns nothing, asking nothing, when the token lacks a required scope", async () => {
    expect(await client().listAccessible(user, { resourceType: "doc" }, { scopes: ["files:admin"] })).toEqual({ data: [] });
    expect(mgmt.calls).toEqual([]);
  });

  it("holds a delegated listing to the token's own scopes, as a listing echoes no principal", async () => {
    // The verified token carries files:read and files:write.
    expect((await client().listAccessible(delegated, { resourceType: "doc", permission: "doc:write" }, { scopes: ["files:write"] })).data).toHaveLength(1);
    expect(await client().listAccessible(delegated, { resourceType: "doc", permission: "doc:write" }, { scopes: ["files:admin"] })).toEqual({ data: [] });
  });
});

describe("filterAccessible", () => {
  type Chunk = { docId?: string | null; text: string };
  const chunk = (docId: string | null | undefined, text = `chunk of ${docId}`): Chunk => ({ docId, text });
  const byDoc = (c: Chunk) => c.docId;
  const opts = { resourceType: "doc", permission: "doc:read" };

  // Allows even-numbered res_N ids, by batch; lists them, by page.
  const even = (id: string) => Number(id.slice(4)) % 2 === 0;
  const answerEven = (reach: string[], pageSize?: number) => (call: Call) => {
    if (call.url.endsWith("/evaluations")) {
      const evs = call.body!.evaluations as { resource: { id: string } }[];
      const context = byToken(call) ? { context: { principal: { ...mgmt.echo, scope: "files:read files:write" } } } : {};
      return Response.json({ evaluations: evs.map((e) => ({ decision: even(e.resource.id), ...context })) });
    }
    const q = (call.body!.page ?? {}) as { token?: string; limit?: number };
    const page = Number(q.token ?? 1);
    const limit = pageSize ?? q.limit ?? 20;
    const rows: AccessibleResource[] = reach
      .slice((page - 1) * limit, page * limit)
      .map((id) => ({ id, resource_type: "doc", name: id, roles: ["viewer"] }));
    return Response.json({
      results: rows.map(({ id, resource_type, ...properties }) => ({ type: resource_type, id, properties })),
      page: { next_token: page * limit < reach.length ? String(page + 1) : "", count: rows.length, total: reach.length },
    });
  };
  const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `res_${from + i}`);
  const batchCalls = () => mgmt.calls.filter((c) => c.url.endsWith("/evaluations"));
  const listCalls = () => mgmt.calls.filter((c) => c.url.endsWith("/search/resource"));
  // A search answer with no page: the listing ends at the first short or empty page.
  const results = (list: string[], extra: Record<string, unknown> = {}) =>
    Response.json({ results: list.map((id) => ({ type: "doc", id, properties: { name: id, roles: [], ...extra } })) });

  it("defaults its threshold to one batch request", () => {
    expect(DEFAULT_FILTER_THRESHOLD).toBe(MAX_BATCH_ITEMS);
  });

  it.each([
    ["delegated", delegated],
    ["undelegated", user],
  ])("checks a small %s set by batch, keeping order, duplicates, and dropping items without an id", async (_, who) => {
    mgmt.answer = answerEven([]);
    const items = [chunk("res_2", "a"), chunk("res_1"), chunk(undefined), chunk("res_4"), chunk("res_2", "b"), chunk(null), chunk("")];
    const out = await client().filterAccessible(who, items, byDoc, opts);
    expect(out.map((c) => c.text)).toEqual(["a", "chunk of res_4", "b"]);

    expect(listCalls()).toEqual([]);
    expect(batchCalls()).toHaveLength(1);
    const body = batchCalls()[0]!.body!;
    // Each distinct id is asked about once.
    expect((body.evaluations as { resource: { id: string } }[]).map((e) => e.resource.id)).toEqual(["res_2", "res_1", "res_4"]);
    expect(body).toHaveProperty("subject", who.isDelegated ? { type: "token", id: "delegated-token", properties: { audience: AUDIENCE } } : { type: "user", id: "user_u" });
  });

  it("asks nothing for no items, or none with an id", async () => {
    expect(await client().filterAccessible(user, [], byDoc, opts)).toEqual([]);
    expect(await client().filterAccessible(user, [chunk(undefined), chunk("")], byDoc, opts)).toEqual([]);
    expect(mgmt.calls).toEqual([]);
  });

  it("chunks a batch at 100 ids when the threshold allows more", async () => {
    mgmt.answer = answerEven([]);
    const items = ids(250).map((id) => chunk(id));
    const out = await client().filterAccessible(delegated, items, byDoc, { ...opts, threshold: Infinity });
    expect(out).toHaveLength(125);
    expect(batchCalls().map((c) => (c.body!.evaluations as unknown[]).length)).toEqual([100, 100, 50]);
    expect(listCalls()).toEqual([]);
  });

  it.each([
    ["delegated", delegated],
    ["undelegated", user],
  ])("lists a large %s set's reach, every page, and filters locally in order", async (_, who) => {
    // The principal reaches 250 docs, some among the candidates.
    const reach = [...ids(240, 1000), "res_5", "res_149", "res_7"];
    mgmt.answer = answerEven(reach);
    const items = [...ids(DEFAULT_FILTER_THRESHOLD + 50).map((id) => chunk(id)), chunk("res_5", "again")];
    const out = await client().filterAccessible(who, items, byDoc, opts);
    expect(out.map((c) => c.text)).toEqual(["chunk of res_5", "chunk of res_7", "chunk of res_149", "again"]);

    expect(batchCalls()).toEqual([]);
    expect(listCalls()).toHaveLength(3);
    const bodies = listCalls().map((c) => c.body!);
    expect(bodies.map((b) => (b.page as { token?: string }).token)).toEqual([undefined, "2", "3"]);
    for (const b of bodies) {
      expect((b.page as { limit: number }).limit).toBe(100);
      expect(b.action).toEqual({ name: "doc:read" });
      expect(b.resource).toEqual({ type: "doc" });
      expect(b.subject).toEqual(who.isDelegated ? { type: "token", id: "delegated-token", properties: { audience: AUDIENCE } } : { type: "user", id: "user_u" });
    }
  });

  it("stops when the listing carries no next page token", async () => {
    mgmt.answer = () => results(ids(150, 0));
    const out = await client().filterAccessible(delegated, ids(10).map((id) => chunk(id)), byDoc, { ...opts, threshold: 0 });
    expect(out).toHaveLength(10);
    expect(listCalls()).toHaveLength(1);
  });

  it("keeps no ancestor listed only via a descendant", async () => {
    mgmt.answer = () =>
      Response.json({
        results: [
          { type: "doc", id: "res_1", properties: { name: "a", roles: [], via_descendant: true } },
          { type: "doc", id: "res_2", properties: { name: "b", roles: ["viewer"] } },
        ],
      });
    const out = await client().filterAccessible(user, [chunk("res_1"), chunk("res_2")], byDoc, { ...opts, threshold: 0 });
    expect(out.map(byDoc)).toEqual(["res_2"]);
  });

  it("gives up on a listing past maxListed, from the first page's total", async () => {
    mgmt.answer = answerEven(ids(10_001, 5000));
    const err = await client()
      .filterAccessible(user, ids(200).map((id) => chunk(id)), byDoc, opts)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ListingTooLargeError);
    expect(err).toMatchObject({ resourceType: "doc", maxListed: 10_000 });
    expect(listCalls()).toHaveLength(1);
  });

  it("gives up past maxListed when the listing carries no total", async () => {
    mgmt.answer = (call) => {
      const page = Number((call.body!.page as { token?: string }).token ?? 1);
      return Response.json({
        results: ids(100, page * 100).map((id) => ({ type: "doc", id, properties: { name: id, roles: [] } })),
        page: { next_token: String(page + 1) },
      });
    };
    await expect(
      client().filterAccessible(delegated, [chunk("res_1")], byDoc, { ...opts, threshold: 0, maxListed: 250 }),
    ).rejects.toBeInstanceOf(ListingTooLargeError);
    expect(listCalls()).toHaveLength(3);
  });

  describe("scopes", () => {
    it("drops every item, asking nothing, when the token lacks a scope", async () => {
      mgmt.answer = answerEven([]);
      const out = await client().filterAccessible(delegated, [chunk("res_2")], byDoc, { ...opts, scopes: ["files:admin"] });
      expect(out).toEqual([]);
      expect(batchCalls()).toHaveLength(0);
    });

    it("keeps items by batch when the scopes are granted", async () => {
      mgmt.answer = answerEven([]);
      const out = await client().filterAccessible(delegated, [chunk("res_2")], byDoc, { ...opts, scopes: ["files:write"] });
      expect(out.map(byDoc)).toEqual(["res_2"]);
    });

    it("lists nothing, asking nothing, when the token lacks a scope", async () => {
      mgmt.answer = answerEven(ids(5));
      const out = await client().filterAccessible(user, ids(5).map((id) => chunk(id)), byDoc, {
        ...opts,
        threshold: 0,
        scopes: ["files:admin"],
      });
      expect(out).toEqual([]);
      expect(mgmt.calls).toEqual([]);
    });

    it("keeps listed items when the token holds the scopes", async () => {
      mgmt.answer = answerEven(ids(5));
      const out = await client().filterAccessible(user, ids(5).map((id) => chunk(id)), byDoc, {
        ...opts,
        threshold: 0,
        scopes: ["files:read"],
      });
      expect(out).toHaveLength(5);
    });
  });

  it("needs a resource type and a permission", async () => {
    await expect(client().filterAccessible(user, [chunk("res_1")], byDoc, { resourceType: "", permission: "doc:read" })).rejects.toThrow(
      /resourceType/,
    );
    await expect(client().filterAccessible(user, [chunk("res_1")], byDoc, { resourceType: "doc", permission: "" })).rejects.toThrow(
      /permission/,
    );
  });
});

describe("approvals (pontive-spec 51)", () => {
  const URL_1 = "https://auth.acme.com/approve?approval_request=apr_1";
  const required = (id = "apr_1", url = URL_1) => ({
    reason: "approval_required",
    approval_request: { id, status: "pending", url, expires_at: "2026-12-09T05:10:00Z", retry_after: 5 },
  });
  const agent: Principal = { ...user, sub: "agt_a", kind: "agent", orgId: undefined };

  describe("check", () => {
    it("throws ApprovalRequiredError, carrying the request, for an allow a rule gates", async () => {
      mgmt.answer = () => Response.json({ decision: false, context: { principal: mgmt.echo, ...required() } });
      const err = await client()
        .check(delegated, "invoice_pay", { type: "invoice", id: "res_inv42" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect(err).toMatchObject({ requestId: "apr_1", approvalUrl: URL_1, expiresAt: "2026-12-09T05:10:00Z", retryAfter: 5 });
      // A plain check: no context.approval, so nothing is created or spent.
      expect(mgmt.calls[0]!.body!.context).toBeUndefined();
    });

    it("makes an action check by token, with the summary, digest and a pinned request in context", async () => {
      await client().check(agent, "invoice_pay", { type: "invoice", id: "res_inv42" }, {
        approval: { summary: "Pay invoice INV-0042", detailsDigest: "sha256:ab", requestId: "apr_1" },
      });
      expect(mgmt.calls[0]!.body).toEqual({
        subject: { type: "token", id: "user-token", properties: { audience: AUDIENCE } },
        action: { name: "invoice_pay" },
        resource: { type: "invoice", id: "res_inv42" },
        context: { approval: { summary: "Pay invoice INV-0042", details_digest: "sha256:ab" }, approval_request_id: "apr_1" },
      });
    });

    it("sends an empty approval for an action check with nothing to say, by token even for a user, so a third-party client is gated", async () => {
      expect(await client().check(user, "doc:write", doc, { approval: {} })).toBe(true);
      expect(mgmt.calls[0]!.body).toMatchObject({ subject: { type: "token", id: "user-token", properties: { audience: AUDIENCE } }, context: { approval: {} } });
    });

    it("throws ApprovalDeniedError after a denial or an expiry, and an ApprovalError at a limit", async () => {
      mgmt.answer = () => Response.json({ decision: false, context: { ...required(), reason: "approval_denied" } });
      await expect(client().check(delegated, "doc:write", doc, { approval: {} })).rejects.toBeInstanceOf(ApprovalDeniedError);
      mgmt.answer = () => Response.json({ decision: false, context: { ...required(), reason: "approval_expired" } });
      await expect(client().check(delegated, "doc:write", doc, { approval: {} })).rejects.toMatchObject({ code: "approval_expired" });
      mgmt.answer = () => Response.json({ decision: false, context: { reason: "approval_queue_full" } });
      const err = await client()
        .check(delegated, "doc:write", doc, { approval: {} })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApprovalError);
      expect(err).not.toBeInstanceOf(ApprovalRequiredError);
      expect(err).toMatchObject({ code: "approval_queue_full" });
    });

    it("answers false, not approval required, when the token lacks a required scope", async () => {
      mgmt.answer = () => Response.json({ decision: false, context: { principal: mgmt.echo, ...required() } });
      expect(await client().check(delegated, "doc:write", doc, { scopes: ["files:write"] })).toBe(false);
    });

    it("tests the scopes before an action check, so no approval is asked for or spent (pontive-spec 56 D7)", async () => {
      mgmt.answer = () => Response.json({ decision: false, context: { principal: mgmt.echo, ...required() } });
      expect(await client().check(delegated, "doc:write", doc, { scopes: ["files:admin"], approval: { summary: "Write doc" } })).toBe(false);
      expect(mgmt.calls).toEqual([]);
    });
  });

  describe("checkBatch", () => {
    const items = ["res_1", "res_2", "res_3"].map((id) => ({ permission: "doc:read", resource: { type: "doc", id } }));
    beforeEach(() => {
      mgmt.answer = () =>
        Response.json({
          evaluations: [
            { decision: true },
            { decision: false, context: required("apr_2") },
            { decision: false, context: { reason: "approval_required" } },
          ],
        });
    });

    it("answers gated items false by default, failing closed", async () => {
      expect(await client().checkBatch(user, items)).toEqual([true, false, false]);
    });

    it("throws with onApprovalRequired: throw once every item is answered, naming each gated item with its request when one exists", async () => {
      const err = (await client()
        .checkBatch(user, items, { onApprovalRequired: "throw" })
        .catch((e: unknown) => e)) as ApprovalRequiredError;
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect(err.answers).toEqual([true, false, false]);
      expect(err.items).toEqual([
        { index: 1, permission: "doc:read", resource: { type: "doc", id: "res_2" }, request: expect.objectContaining({ id: "apr_2" }) },
        { index: 2, permission: "doc:read", resource: { type: "doc", id: "res_3" } },
      ]);
      expect(err.requestId).toBe("apr_2");
      // A batch never makes an action check.
      expect(mgmt.calls[0]!.body!.evaluations).toEqual(items.map((i) => ({ action: { name: i.permission }, resource: i.resource })));
    });


  });

  describe("filterAccessible", () => {
    const chunks = ["res_1", "res_2", "res_3"].map((docId) => ({ docId }));

    it("leaves an item that needs approval out by batch, or throws when asked to", async () => {
      mgmt.answer = () =>
        Response.json({ evaluations: [{ decision: true }, { decision: false, context: required() }, { decision: false }] });
      const opts = { resourceType: "doc", permission: "doc:read" };
      expect(await client().filterAccessible(user, chunks, (c) => c.docId, opts)).toEqual([{ docId: "res_1" }]);
      await expect(
        client().filterAccessible(user, chunks, (c) => c.docId, { ...opts, onApprovalRequired: "throw" }),
      ).rejects.toBeInstanceOf(ApprovalRequiredError);
    });

    it("reads a listed row's approval_required, on the row or in its properties: never kept, reported for a candidate when asked", async () => {
      mgmt.answer = () =>
        Response.json({
          results: [
            { type: "doc", id: "res_1", properties: { name: "1", roles: [] } },
            { type: "doc", id: "res_2", approval_required: true, properties: { name: "2", roles: [] } },
            { type: "doc", id: "res_3", properties: { name: "3", roles: [], approval_required: true } },
            { type: "doc", id: "res_9", properties: { name: "9", roles: [], approval_required: true } },
          ],
        });
      const opts = { resourceType: "doc", permission: "doc:read", threshold: 0 };
      expect(await client().filterAccessible(user, chunks, (c) => c.docId, opts)).toEqual([{ docId: "res_1" }]);

      const err = (await client()
        .filterAccessible(user, chunks, (c) => c.docId, { ...opts, onApprovalRequired: "throw" })
        .catch((e: unknown) => e)) as ApprovalRequiredError;
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect(err.items).toEqual([
        { index: 1, permission: "doc:read", resource: { type: "doc", id: "res_2" } },
        { index: 2, permission: "doc:read", resource: { type: "doc", id: "res_3" } },
      ]);
      expect(err.request).toBeUndefined();
    });
  });
});

describe("managementAudience", () => {
  it("is the management API's origin, with no path and no trailing slash (route review D51)", () => {
    for (const url of ["https://api.us.pontive.com", "https://api.us.pontive.com/", "https://api.us.pontive.com/v1", "https://API.us.pontive.com/mgmt/v1?x=1#y"]) {
      expect(managementAudience(url)).toBe("https://api.us.pontive.com");
    }
    expect(managementAudience(" http://localhost:9091/v1 ")).toBe("http://localhost:9091");
    expect(managementAudience("api.us.pontive.com/")).toBe("api.us.pontive.com");
  });
});
