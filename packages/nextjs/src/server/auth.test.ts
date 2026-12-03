import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RefreshOutcome, Session } from "@pontive/pontkit-server";

// The core is tested on its own; these tests cover only what the Next adapter
// adds on top: forwarding the refreshed cookie to the request being handled,
// appending Set-Cookie to whatever response goes out, and the app's decision.
const outcome: { value: RefreshOutcome } = { value: { session: null, setCookies: [], cookieHeader: "" } };

vi.mock("@pontive/pontkit-server", () => ({
  createServerAuth: () => ({
    handle: async (req: Request) =>
      new URL(req.url).pathname === "/api/auth/login" ? new Response(null, { status: 302 }) : null,
    getSession: async () => null,
    refresh: async () => outcome.value,
    providerProps: async () => ({ appId: "app_1", domain: "https://i.example", claimUrl: "/api/auth/claim" }),
  }),
}));

const { pontiveAuth } = await import("./auth");

const session: Session = {
  user: { id: "usr_1", emailVerified: true },
  accessToken: "at_2",
  expiresAt: Date.now() + 900_000,
  organization: null,
  claims: {},
};

const config = { issuer: "https://i.example", clientId: "app_1", sessionSecret: "s".repeat(40) };

function req(path: string): Request {
  return new Request(`https://app.example${path}`, { headers: { cookie: "pontive_session=old" } });
}

beforeEach(() => {
  outcome.value = { session, setCookies: [], cookieHeader: "pontive_session=old" };
});

describe("pontiveAuth().middleware", () => {
  it("forwards the refreshed cookie to this request and sets it on the response", async () => {
    outcome.value = {
      session,
      setCookies: ["pontive_session=new; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure"],
      cookieHeader: "pontive_session=new",
    };

    const res = await pontiveAuth(config).middleware(req("/projects"));

    // NextResponse.next({ request: { headers } }) carries the overridden
    // request cookie to the page rendered for this request.
    expect(res.headers.get("x-middleware-request-cookie")).toBe("pontive_session=new");
    expect(res.headers.getSetCookie()).toEqual(outcome.value.setCookies);
  });

  it("adds its cookies to the response the app decides on", async () => {
    outcome.value = { session: null, setCookies: ["pontive_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"], cookieHeader: "" };

    const res = await pontiveAuth(config).middleware(req("/projects"), (s) =>
      s ? undefined : Response.redirect("https://app.example/login", 307),
    );

    expect(res.status).toBe(307);
    expect(res.headers.getSetCookie()).toEqual(outcome.value.setCookies);
  });

  it("lets the request through untouched when the app decides nothing", async () => {
    const res = await pontiveAuth(config).middleware(req("/projects"), () => undefined);

    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

describe("pontiveAuth().middleware in browser mode", () => {
  const handshake = "/__pontive/oauth2/session?client_id=app_1&return_to=%2Fprojects";

  function navigation(headers: Record<string, string>): Request {
    return new Request("https://app.example/projects", { headers });
  }

  beforeEach(() => {
    outcome.value = { session: null, setCookies: [], cookieHeader: "", handshake };
  });

  it("sends a page navigation through the handshake, before the app decides", async () => {
    const decide = vi.fn();
    const res = await pontiveAuth(config).middleware(navigation({ "sec-fetch-mode": "navigate" }), decide);

    expect(res.status).toBe(302);
    // Absolute, because Next's middleware refuses a bare path as a redirect's
    // Location — the bug a real Next server found and a Response did not.
    expect(res.headers.get("location")).toBe(`https://app.example${handshake}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(decide).not.toHaveBeenCalled();
  });

  it("falls back to Accept when the browser sends no fetch metadata", async () => {
    const res = await pontiveAuth(config).middleware(navigation({ accept: "text/html,application/xhtml+xml" }));
    expect(res.status).toBe(302);
  });

  it("lets a fetch, a client-side navigation or a prefetch through without a session", async () => {
    const cases: Record<string, string>[] = [
      { "sec-fetch-mode": "cors", accept: "application/json" },
      { rsc: "1", "sec-fetch-mode": "cors" },
      { "next-router-prefetch": "1", accept: "text/html" },
    ];

    for (const headers of cases) {
      const decide = vi.fn(() => undefined);
      const res = await pontiveAuth(config).middleware(navigation(headers), decide);

      expect(res.status).not.toBe(302);
      expect(decide).toHaveBeenCalledWith(null, expect.anything());
    }
  });
});

describe("pontiveAuth().handlers", () => {
  it("serves the SDK's routes and 404s the rest", async () => {
    const { GET } = pontiveAuth(config).handlers;

    expect((await GET(req("/api/auth/login"))).status).toBe(302);
    expect((await GET(req("/api/auth/unknown"))).status).toBe(404);
  });
});

describe("pontiveAuth().providerProps", () => {
  it("hands the provider's props from the server, claim route included", async () => {
    expect(await pontiveAuth().providerProps()).toEqual({ appId: "app_1", domain: "https://i.example", claimUrl: "/api/auth/claim" });
  });
});
