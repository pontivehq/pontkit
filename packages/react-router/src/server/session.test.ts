import { describe, expect, it, vi } from "vitest";
import { RouterContextProvider } from "react-router";
import type { ServerAuth } from "@pontive/server";
import { pontiveContext, type PontiveRequestContext } from "./context";
import { getPontive, getSession, handleAuth, requireAuth, requireSession } from "./session";

const SESSION = { user: { sub: "user_1" }, accessToken: "at" } as never;

function contextWith(over: Partial<PontiveRequestContext> = {}): RouterContextProvider {
  const context = new RouterContextProvider();
  context.set(pontiveContext, {
    session: SESSION,
    providerProps: async () => ({ appId: "app_1", domain: "/api/auth", mode: "server" }) as never,
    auth: { handle: vi.fn(async () => null) } as unknown as ServerAuth,
    basePath: "/api/auth",
    ...over,
  });
  return context;
}

describe("getSession", () => {
  it("is the session pontiveMiddleware() left on the router context, or null", () => {
    expect(getSession(contextWith())).toBe(SESSION);
    expect(getSession(contextWith({ session: null }))).toBeNull();
  });

  it("says how to add the middleware when it has not run", () => {
    expect(() => getSession(new RouterContextProvider())).toThrow(/export const middleware: Route.MiddlewareFunction\[\] = \[pontiveMiddleware\(\)\]/);
    expect(() => getSession(undefined as never)).toThrow(/pontiveMiddleware\(\) has not run/);
  });
});

describe("requireSession", () => {
  it("is the session, or a 401 Response for a signed-out request", () => {
    expect(requireSession(contextWith())).toBe(SESSION);
    let thrown: unknown;
    try {
      requireSession(contextWith({ session: null }));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(401);
  });
});

describe("requireAuth", () => {
  it("is the session for a signed-in request", () => {
    expect(requireAuth({ context: contextWith(), url: new URL("http://localhost/orders") })).toBe(SESSION);
  });

  it("sends a signed-out visitor to sign in with a document load, and back to the page after", () => {
    let thrown: unknown;
    try {
      requireAuth({ context: contextWith({ session: null, basePath: "/auth" }), url: new URL("http://localhost/orders?tab=open") });
    } catch (e) {
      thrown = e;
    }
    const response = thrown as Response;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/auth/login?returnTo=%2Forders%3Ftab%3Dopen");
    expect(response.headers.get("x-remix-reload-document") ?? response.headers.get("x-react-router-reload-document")).toBe("true");
  });
});

describe("getPontive", () => {
  it("is the provider's props for the request", async () => {
    expect(await getPontive(contextWith())).toEqual({ appId: "app_1", domain: "/api/auth", mode: "server" });
  });
});

describe("handleAuth", () => {
  it("answers with the server auth's route, or a 404 for a path under /api/auth it has none for", async () => {
    const answer = new Response("login");
    const auth = { handle: vi.fn(async (request: Request) => (request.url.endsWith("/login") ? answer : null)) } as unknown as ServerAuth;
    const context = contextWith({ auth });
    expect(await handleAuth({ request: new Request("http://localhost/api/auth/login"), context })).toBe(answer);
    expect((await handleAuth({ request: new Request("http://localhost/api/auth/nothing"), context })).status).toBe(404);
  });
});
