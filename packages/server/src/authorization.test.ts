import { beforeEach, describe, expect, it } from "vitest";

import {
  AuthorizationError,
  createAuthorizationClient,
  DEFAULT_FILTER_THRESHOLD,
  ListingTooLargeError,
  MAX_BATCH_ITEMS,
  type AccessibleResource,
  type TokenPrincipal,
} from "./authorization";
import { resetOidcCaches } from "./oidc";
import type { Principal } from "./resource-server";

const MGMT = "https://api.us.pontive.com";
const ISSUER = "https://acme.auth.us.pontive.app";

const user: Principal = {
  sub: "usr_u",
  kind: "user",
  clientId: "app_1",
  orgId: "org_a",
  roles: ["editor"],
  permissions: [],
  scopes: ["files:read", "files:write"],
  isDelegated: false,
  token: "user-token",
};

const delegated: Principal = {
  sub: "usr_u",
  kind: "user",
  clientId: "agt_g",
  orgId: "org_a",
  roles: [],
  permissions: [],
  scopes: ["files:read", "files:write"],
  isDelegated: true,
  actor: { sub: "agt_g", kind: "agent", agentInstance: "run-1" },
  token: "delegated-token",
};

const conduit: Principal = { ...user, actor: { sub: "svc_api", kind: "service_account" } };

type Call = { method: string; url: string; auth: string | null; body?: Record<string, unknown> };

class FakeManagement {
  calls: Call[] = [];
  tokenRequests: URLSearchParams[] = [];
  /** The answer for each request; defaults to an allow. */
  answer: (call: Call) => Response = (call) => {
    if (call.url.includes("/check/batch")) {
      const items = (call.body?.items as unknown[]) ?? [];
      return Response.json({
        results: items.map(() => ({ allowed: true })),
        ...(call.body?.token ? { principal: this.echo } : {}),
      });
    }
    if (call.url.includes("/accessible-resources")) {
      return Response.json({
        data: [{ id: "res_1", resource_type: "doc", name: "D1", roles: ["viewer"] }],
        pagination: { page: 1, limit: 20, total: 1, total_pages: 1 },
      });
    }
    return Response.json({ allowed: true, ...(call.body?.token ? { principal: this.echo } : {}) });
  };
  echo: TokenPrincipal = { sub: "usr_u", act: { sub: "agt_g" }, aud: ["https://files"], scope: "files:read", org_id: "org_a" };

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

let mgmt: FakeManagement;
const client = (credential: Parameters<typeof createAuthorizationClient>[0]["credential"] = "sk_test") =>
  createAuthorizationClient({ managementUrl: `${MGMT}/`, issuer: ISSUER, credential, fetch: mgmt.fetch });

beforeEach(() => {
  resetOidcCaches();
  mgmt = new FakeManagement();
});

const doc = { type: "doc", id: "res_1" };

describe("check", () => {
  it("checks an undelegated principal by subject", async () => {
    expect(await client().check(user, "doc:write", doc)).toBe(true);
    expect(mgmt.calls).toEqual([
      {
        method: "POST",
        url: `${MGMT}/mgmt/v1/authz/check`,
        auth: "Bearer sk_test",
        body: { user_id: "usr_u", permission: "doc:write", resource_type: "doc", resource_id: "res_1" },
      },
    ]);
  });

  it("checks a service-account conduit as its subject", async () => {
    await client().check(conduit, "doc:write", doc);
    expect(mgmt.calls[0]!.body).toMatchObject({ user_id: "usr_u" });
    expect(mgmt.calls[0]!.body).not.toHaveProperty("token");
  });

  it("checks a delegated principal by token and never names the user (S81)", async () => {
    expect(await client().check(delegated, "doc:write", doc)).toBe(true);
    const body = mgmt.calls[0]!.body!;
    expect(body).toEqual({ token: "delegated-token", permission: "doc:write", resource_type: "doc", resource_id: "res_1" });
    expect(body).not.toHaveProperty("user_id");
  });

  it("passes the server's denial through", async () => {
    mgmt.answer = () => Response.json({ allowed: false, principal: mgmt.echo });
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

  it("keeps the status when the refusal has no JSON body", async () => {
    mgmt.answer = () => new Response("bad gateway", { status: 502 });
    await expect(client().check(user, "doc:write", doc)).rejects.toMatchObject({ status: 502, code: undefined });
  });

  it("exchanges client credentials once for a management token", async () => {
    const c = client({ clientId: "svc_rs", clientSecret: "s3cret" });
    await c.check(user, "doc:read", doc);
    await c.check(user, "doc:read", doc);
    expect(mgmt.tokenRequests).toHaveLength(1);
    expect(mgmt.tokenRequests[0]!.get("grant_type")).toBe("client_credentials");
    expect(mgmt.tokenRequests[0]!.get("resource")).toBe(`${MGMT}/mgmt`);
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
      const its = call.body!.items as { resource_id: string }[];
      return Response.json({
        results: its.map((it) => ({ allowed: Number(it.resource_id.slice(4)) % 2 === 0 })),
        principal: mgmt.echo,
      });
    };
    const out = await client().checkBatch(delegated, items(MAX_BATCH_ITEMS + 5));
    expect(out).toHaveLength(105);
    expect(out.slice(0, 4)).toEqual([true, false, true, false]);
    expect(out[104]).toBe(true);
    expect(mgmt.calls.map((c) => c.url)).toEqual([`${MGMT}/mgmt/v1/authz/check/batch`, `${MGMT}/mgmt/v1/authz/check/batch`]);
    expect((mgmt.calls[0]!.body!.items as unknown[]).length).toBe(100);
    expect((mgmt.calls[1]!.body!.items as unknown[]).length).toBe(5);
    for (const c of mgmt.calls) {
      expect(c.body).toHaveProperty("token", "delegated-token");
      expect(c.body).not.toHaveProperty("user_id");
    }
  });

  it("sends an undelegated batch by subject", async () => {
    expect(await client().checkBatch(user, items(2))).toEqual([true, true]);
    expect(mgmt.calls[0]!.body).toEqual({
      user_id: "usr_u",
      items: [
        { permission: "doc:read", resource_type: "doc", resource_id: "res_0" },
        { permission: "doc:read", resource_type: "doc", resource_id: "res_1" },
      ],
    });
  });

  it("denies every item without a required scope", async () => {
    expect(await client().checkBatch(delegated, items(3), { scopes: ["files:write"] })).toEqual([false, false, false]);
  });

  it("asks nothing for no items", async () => {
    expect(await client().checkBatch(user, [])).toEqual([]);
    expect(mgmt.calls).toEqual([]);
  });

  it("refuses an answer that does not cover every item", async () => {
    mgmt.answer = () => Response.json({ results: [{ allowed: true }] });
    await expect(client().checkBatch(user, items(2))).rejects.toBeInstanceOf(AuthorizationError);
  });
});

describe("listAccessible", () => {
  it("lists a delegated principal's reach by token, in a POST body, never in the URL", async () => {
    const page = await client().listAccessible(delegated, { resourceType: "doc", permission: "doc:read", page: 2, limit: 10 });
    expect(page.data.map((r) => r.id)).toEqual(["res_1"]);
    expect(page.pagination?.total).toBe(1);

    const call = mgmt.calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${MGMT}/mgmt/v1/authz/accessible-resources`);
    expect(call.url).not.toContain("delegated-token");
    expect(call.body).toEqual({ token: "delegated-token", resource_type: "doc", permission: "doc:read", page: 2, limit: 10 });
  });

  it("lists an undelegated principal by subject", async () => {
    await client().listAccessible(user, { resourceType: "doc", organizationId: "org_a" });
    const params = new URL(mgmt.calls[0]!.url).searchParams;
    expect(params.get("principal")).toBe("usr_u");
    expect(params.get("organization_id")).toBe("org_a");
    expect(params.has("token")).toBe(false);
    expect(mgmt.calls[0]!.method).toBe("GET");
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
    if (call.url.includes("/check/batch")) {
      const its = call.body!.items as { resource_id: string }[];
      return Response.json({
        results: its.map((it) => ({ allowed: even(it.resource_id) })),
        ...(call.body?.token ? { principal: { ...mgmt.echo, scope: "files:read files:write" } } : {}),
      });
    }
    const q = call.body ?? Object.fromEntries(new URL(call.url).searchParams);
    const page = Number(q.page ?? 1);
    const limit = pageSize ?? Number(q.limit ?? 20);
    const rows: AccessibleResource[] = reach
      .slice((page - 1) * limit, page * limit)
      .map((id) => ({ id, resource_type: "doc", name: id, roles: ["viewer"] }));
    return Response.json({
      data: rows,
      pagination: { page, limit, total: reach.length, total_pages: Math.ceil(reach.length / limit) },
    });
  };
  const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `res_${from + i}`);
  const batchCalls = () => mgmt.calls.filter((c) => c.url.includes("/check/batch"));
  const listCalls = () => mgmt.calls.filter((c) => c.url.includes("/accessible-resources"));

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
    expect((body.items as { resource_id: string }[]).map((i) => i.resource_id)).toEqual(["res_2", "res_1", "res_4"]);
    if (who.isDelegated) {
      expect(body).toHaveProperty("token", "delegated-token");
      expect(body).not.toHaveProperty("user_id");
    } else {
      expect(body).toHaveProperty("user_id", "usr_u");
    }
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
    expect(batchCalls().map((c) => (c.body!.items as unknown[]).length)).toEqual([100, 100, 50]);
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
    const pages = listCalls().map((c) => (who.isDelegated ? c.body! : Object.fromEntries(new URL(c.url).searchParams)));
    expect(pages.map((p) => String(p.page))).toEqual(["1", "2", "3"]);
    for (const p of pages) {
      expect(String(p.limit)).toBe("100");
      expect(p.permission).toBe("doc:read");
      expect(p.resource_type).toBe("doc");
    }
    if (who.isDelegated) {
      for (const c of listCalls()) {
        expect(c.method).toBe("POST");
        expect(c.body).toHaveProperty("token", "delegated-token");
      }
    } else {
      for (const c of listCalls()) expect(new URL(c.url).searchParams.get("principal")).toBe("usr_u");
    }
  });

  it("pages until a short page when the listing carries no pagination", async () => {
    const reach = ids(150, 0);
    mgmt.answer = (call) => {
      const page = Number(call.body!.page);
      return Response.json({
        data: reach.slice((page - 1) * 100, page * 100).map((id) => ({ id, resource_type: "doc", name: id, roles: [] })),
      });
    };
    const out = await client().filterAccessible(delegated, ids(10).map((id) => chunk(id)), byDoc, { ...opts, threshold: 0 });
    expect(out).toHaveLength(10);
    expect(listCalls()).toHaveLength(2);
  });

  it("keeps no ancestor listed only via a descendant", async () => {
    mgmt.answer = () =>
      Response.json({
        data: [
          { id: "res_1", resource_type: "doc", name: "a", roles: [], via_descendant: true },
          { id: "res_2", resource_type: "doc", name: "b", roles: ["viewer"] },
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
    mgmt.answer = (call) =>
      Response.json({ data: ids(100, Number(call.body!.page) * 100).map((id) => ({ id, resource_type: "doc", name: id, roles: [] })) });
    await expect(
      client().filterAccessible(delegated, [chunk("res_1")], byDoc, { ...opts, threshold: 0, maxListed: 250 }),
    ).rejects.toBeInstanceOf(ListingTooLargeError);
    expect(listCalls()).toHaveLength(3);
  });

  describe("scopes", () => {
    it("drops every item by batch when the echoed scopes lack one", async () => {
      mgmt.answer = answerEven([]);
      const out = await client().filterAccessible(delegated, [chunk("res_2")], byDoc, { ...opts, scopes: ["files:admin"] });
      expect(out).toEqual([]);
      expect(batchCalls()).toHaveLength(1);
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
