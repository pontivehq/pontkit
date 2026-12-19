import { describe, expect, it, vi } from "vitest";
import type { ServerAuth } from "@pontive/server";
import { createAuth, handleRequest, isPageNavigation } from "./request";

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

const page = (headers: Record<string, string> = { "sec-fetch-mode": "navigate" }) =>
  new Request("http://localhost/orders", { headers });

describe("handleRequest", () => {
  it("answers the SDK's routes itself, before anything else runs", async () => {
    const answer = new Response("routed");
    const auth = fakeAuth({ handle: vi.fn(async () => answer) });
    const next = vi.fn();
    expect(await handleRequest(auth, { request: page(), next })).toBe(answer);
    expect(next).not.toHaveBeenCalled();
    expect(auth.refresh).not.toHaveBeenCalled();
  });

  it("sends a page load through the handshake, and nothing else", async () => {
    const auth = fakeAuth({ refresh: vi.fn(async () => ({ session: null, setCookies: [], cookieHeader: "", handshake: "https://issuer/h" })) });
    const next = vi.fn(async () => ({ response: new Response("page") }));
    const redirected = (await handleRequest(auth, { request: page(), next })) as Response;
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe("https://issuer/h");

    const call = new Request("http://localhost/_serverFn/x", { method: "POST" });
    const result = (await handleRequest(auth, { request: call, next })) as { response: Response };
    expect(await result.response.text()).toBe("page");
  });

  it("passes the session on, with the provider's props read once from the refreshed cookies", async () => {
    const auth = fakeAuth();
    let context: { pontive: { session: unknown; providerProps(): Promise<unknown> } } | undefined;
    const next = vi.fn(async (options: { context: never }) => {
      context = options.context;
      return { response: new Response("page") };
    });
    await handleRequest(auth, { request: page(), next });
    expect(context?.pontive.session).toBe(SESSION);
    await context?.pontive.providerProps();
    await context?.pontive.providerProps();
    expect(auth.providerProps).toHaveBeenCalledTimes(1);
    expect(auth.providerProps).toHaveBeenCalledWith("s=1");
  });

  it("sets the refreshed cookies on the response and the request", async () => {
    const auth = fakeAuth({ refresh: vi.fn(async () => ({ session: SESSION, setCookies: ["s=2; Path=/"], cookieHeader: "s=2" })) });
    const request = page();
    const result = (await handleRequest(auth, { request, next: async () => ({ response: new Response("page") }) })) as { response: Response };
    expect(result.response.headers.getSetCookie()).toEqual(["s=2; Path=/"]);
    expect(request.headers.get("cookie")).toBe("s=2");
    expect(auth.prepareFlow).not.toHaveBeenCalled();
  });

  it("starts a signed-out visitor's flow, and copies a response whose headers are immutable", async () => {
    const auth = fakeAuth({
      refresh: vi.fn(async () => ({ session: null, setCookies: [], cookieHeader: "" })),
      prepareFlow: vi.fn(async () => ["flow=1; Path=/"]),
    });
    const immutable = Response.redirect("http://localhost/elsewhere", 307);
    const result = (await handleRequest(auth, { request: page(), next: async () => ({ response: immutable }) })) as { response: Response };
    expect(result.response).not.toBe(immutable);
    expect(result.response.status).toBe(307);
    expect(result.response.headers.get("location")).toBe("http://localhost/elsewhere");
    expect(result.response.headers.getSetCookie()).toEqual(["flow=1; Path=/"]);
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

describe("createAuth", () => {
  const env = {
    PONTIVE_ISSUER: "https://acme-dev.auth.us.pontive.dev",
    PONTIVE_CLIENT_ID: "app_1",
    PONTIVE_CLIENT_SECRET: "secret",
    PONTIVE_SESSION_SECRET: "x".repeat(32),
  };

  it("reads the API's identifier from PONTIVE_API_IDENTIFIER, so the app names only its scopes", async () => {
    vi.stubEnv("PONTIVE_ISSUER", env.PONTIVE_ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", env.PONTIVE_CLIENT_ID);
    vi.stubEnv("PONTIVE_CLIENT_SECRET", env.PONTIVE_CLIENT_SECRET);
    vi.stubEnv("PONTIVE_SESSION_SECRET", env.PONTIVE_SESSION_SECRET);
    try {
      const props = await createAuth({ api: { scopes: ["read"] } }, { PONTIVE_API_IDENTIFIER: "api://acme" }).providerProps();
      expect(props.scope).toContain("read");
      expect(props.mode).toBe("server");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
