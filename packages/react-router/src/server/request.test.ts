import { describe, expect, it, vi } from "vitest";
import { RouterContextProvider } from "react-router";
import type { ServerAuth } from "@pontive/server";
import { pontiveContext } from "./context";
import { basePathOf, createAuth, handleRequest, isPageNavigation } from "./request";

const SESSION = { user: { sub: "user_1", email: "dev@example.com" }, accessToken: "at" } as never;

function fakeAuth(over: Partial<Record<keyof ServerAuth, unknown>> = {}): ServerAuth {
  return {
    handle: vi.fn(async () => null),
    refresh: vi.fn(async () => ({ session: SESSION, setCookies: [], cookieHeader: "s=1" })),
    prepareFlow: vi.fn(async () => []),
    providerProps: vi.fn(async () => ({ appId: "app_1", domain: "/api/auth", mode: "server" })),
    ...over,
  } as unknown as ServerAuth;
}

const page = (headers: Record<string, string> = { "sec-fetch-mode": "navigate" }, path = "/orders") =>
  new Request(`http://localhost${path}`, { headers });

const args = (request: Request) => ({ request, context: new RouterContextProvider() });

describe("handleRequest", () => {
  it("lets the SDK's routes through to their resource route, with the server auth and nothing refreshed", async () => {
    const auth = fakeAuth();
    const a = args(page({}, "/api/auth/login"));
    const next = vi.fn(async () => new Response("routed"));
    expect(await (await handleRequest(auth, "/api/auth", a, next)).text()).toBe("routed");
    expect(auth.refresh).not.toHaveBeenCalled();
    expect(a.context.get(pontiveContext)?.auth).toBe(auth);
    expect(a.context.get(pontiveContext)?.basePath).toBe("/api/auth");
  });

  it("sends a page load through the handshake, and nothing else", async () => {
    const auth = fakeAuth({ refresh: vi.fn(async () => ({ session: null, setCookies: [], cookieHeader: "", handshake: "https://issuer/h" })) });
    const next = vi.fn(async () => new Response("page"));
    const redirected = await handleRequest(auth, "/api/auth", args(page()), next);
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe("https://issuer/h");
    expect(next).not.toHaveBeenCalled();

    const data = new Request("http://localhost/orders.data", { headers: { "sec-fetch-mode": "cors" } });
    expect(await (await handleRequest(auth, "/api/auth", args(data), next)).text()).toBe("page");
  });

  it("leaves the session on the router context, with the provider's props read once from the refreshed cookies", async () => {
    const auth = fakeAuth();
    const a = args(page());
    await handleRequest(auth, "/api/auth", a, async () => new Response("page"));
    const pontive = a.context.get(pontiveContext);
    expect(pontive?.session).toBe(SESSION);
    await pontive?.providerProps();
    await pontive?.providerProps();
    expect(auth.providerProps).toHaveBeenCalledTimes(1);
    expect(auth.providerProps).toHaveBeenCalledWith("s=1");
  });

  it("sets the refreshed cookies on the response and the request", async () => {
    const auth = fakeAuth({ refresh: vi.fn(async () => ({ session: SESSION, setCookies: ["s=2; Path=/"], cookieHeader: "s=2" })) });
    const request = page();
    const response = await handleRequest(auth, "/api/auth", args(request), async () => new Response("page"));
    expect(response.headers.getSetCookie()).toEqual(["s=2; Path=/"]);
    expect(request.headers.get("cookie")).toBe("s=2");
    expect(auth.prepareFlow).not.toHaveBeenCalled();
  });

  it("starts a signed-out visitor's flow, and copies a response whose headers are immutable", async () => {
    const auth = fakeAuth({
      refresh: vi.fn(async () => ({ session: null, setCookies: [], cookieHeader: "" })),
      prepareFlow: vi.fn(async () => ["flow=1; Path=/"]),
    });
    const immutable = Response.redirect("http://localhost/elsewhere", 307);
    const response = await handleRequest(auth, "/api/auth", args(page()), async () => immutable);
    expect(response).not.toBe(immutable);
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost/elsewhere");
    expect(response.headers.getSetCookie()).toEqual(["flow=1; Path=/"]);
  });

  it("puts the rotated cookies on a Response thrown below it too", async () => {
    const auth = fakeAuth({ refresh: vi.fn(async () => ({ session: SESSION, setCookies: ["s=3; Path=/"], cookieHeader: "s=3" })) });
    const thrown = await handleRequest(auth, "/api/auth", args(page()), async () => {
      throw new Response(null, { status: 302, headers: { location: "/" } });
    }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.getSetCookie()).toEqual(["s=3; Path=/"]);
  });
});

describe("isPageNavigation", () => {
  it("is a GET the browser navigates with, or one asking for HTML", () => {
    expect(isPageNavigation(page())).toBe(true);
    expect(isPageNavigation(page({ "sec-fetch-mode": "cors" }))).toBe(false);
    expect(isPageNavigation(page({ accept: "text/html,*/*" }))).toBe(true);
    expect(isPageNavigation(new Request("http://localhost/", { method: "POST" }))).toBe(false);
  });
});

describe("basePathOf", () => {
  it("is /api/auth unless the config names another, without a trailing slash", () => {
    expect(basePathOf({})).toBe("/api/auth");
    expect(basePathOf({ basePath: "/auth/" })).toBe("/auth");
  });
});

describe("createAuth", () => {
  it("reads the API's identifier from PONTIVE_API_IDENTIFIER, so the app names only its scopes", async () => {
    vi.stubEnv("PONTIVE_ISSUER", "https://acme-dev.auth.us.pontive.dev");
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_1");
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "secret");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "x".repeat(32));
    try {
      const props = await createAuth({ api: { scopes: ["read"] } }, { PONTIVE_API_IDENTIFIER: "api://acme" }).providerProps();
      expect(props.scope).toContain("read");
      expect(props.mode).toBe("server");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
