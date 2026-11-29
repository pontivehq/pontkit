import { beforeEach, describe, expect, it } from "vitest";

import { AuthorizationError, createAuthorizationClient, MAX_BATCH_ITEMS, type TokenPrincipal } from "./authorization";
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

describe("checkMany", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ permission: "doc:read", resource: { type: "doc", id: `res_${i}` } }));

  it("sends a delegated batch by token, in chunks of 100, answering in order", async () => {
    mgmt.answer = (call) => {
      const its = call.body!.items as { resource_id: string }[];
      return Response.json({
        results: its.map((it) => ({ allowed: Number(it.resource_id.slice(4)) % 2 === 0 })),
        principal: mgmt.echo,
      });
    };
    const out = await client().checkMany(delegated, items(MAX_BATCH_ITEMS + 5));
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
    expect(await client().checkMany(user, items(2))).toEqual([true, true]);
    expect(mgmt.calls[0]!.body).toEqual({
      user_id: "usr_u",
      items: [
        { permission: "doc:read", resource_type: "doc", resource_id: "res_0" },
        { permission: "doc:read", resource_type: "doc", resource_id: "res_1" },
      ],
    });
  });

  it("denies every item without a required scope", async () => {
    expect(await client().checkMany(delegated, items(3), { scopes: ["files:write"] })).toEqual([false, false, false]);
  });

  it("asks nothing for no items", async () => {
    expect(await client().checkMany(user, [])).toEqual([]);
    expect(mgmt.calls).toEqual([]);
  });

  it("refuses an answer that does not cover every item", async () => {
    mgmt.answer = () => Response.json({ results: [{ allowed: true }] });
    await expect(client().checkMany(user, items(2))).rejects.toBeInstanceOf(AuthorizationError);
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
