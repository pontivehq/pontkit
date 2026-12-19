import type { ProviderProps, RefreshOutcome, ServerAuth, Session } from "@pontive/server";
import { describe, expect, it, vi } from "vitest";
import { requestContext } from "../../context";
import { handleRequest, isPageNavigation, type RequestEventLike } from "./handle";

const SESSION = { user: { id: "user_1", email: "ada@example.com", emailVerified: true } } as Session;

function fakeAuth(outcome: Partial<RefreshOutcome> = {}, routed: Response | null = null) {
  const auth = {
    handle: vi.fn(async () => routed),
    refresh: vi.fn(async (): Promise<RefreshOutcome> => ({ session: null, setCookies: [], cookieHeader: "a=1", ...outcome })),
    prepareFlow: vi.fn(async () => ["flow=1"]),
    providerProps: vi.fn(async (cookie?: string | null) => ({ appId: "app_1", domain: "/api/auth", cookie }) as unknown as ProviderProps),
    getSession: vi.fn(),
  };
  return auth as typeof auth & ServerAuth;
}

/** An event as Nuxt 4 hands it over: the web request beside h3's node request and headers. */
function fakeEvent(init: RequestInit & { url?: string } = {}) {
  const req = new Request(init.url ?? "http://localhost:3000/", init);
  const nodeHeaders: Record<string, string> = { cookie: req.headers.get("cookie") ?? "" };
  const headers = new Headers(req.headers);
  const res = new Headers();
  const event = { req, res: { headers: res }, context: {}, node: { req: { headers: nodeHeaders } }, headers };
  return { event: event as RequestEventLike, res, nodeHeaders, headers };
}

const NAVIGATE = { "sec-fetch-mode": "navigate", accept: "text/html" };

describe("handleRequest", () => {
  it("answers the SDK's own routes, and nothing else runs", async () => {
    const routed = new Response(null, { status: 302, headers: { location: "https://issuer/authorize" } });
    const auth = fakeAuth({}, routed);
    const { event } = fakeEvent({ url: "http://localhost:3000/api/auth/login" });

    expect(await handleRequest(auth, event)).toBe(routed);
    expect(auth.refresh).not.toHaveBeenCalled();
    expect(requestContext(event)).toBeUndefined();
  });

  it("leaves the session, and the provider's props read once, on the request", async () => {
    const auth = fakeAuth({ session: SESSION, cookieHeader: "pontive_session=s" });
    const { event } = fakeEvent({ headers: NAVIGATE });

    expect(await handleRequest(auth, event)).toBeUndefined();
    const context = requestContext(event)!;
    expect(context.session).toBe(SESSION);
    await context.providerProps();
    await context.providerProps();
    expect(auth.providerProps).toHaveBeenCalledTimes(1);
    expect(auth.providerProps).toHaveBeenCalledWith("pontive_session=s");
    expect(auth.prepareFlow).not.toHaveBeenCalled();
  });

  it("sets a refreshed session's cookies, and passes them on to what handles the request next", async () => {
    const auth = fakeAuth({ session: SESSION, setCookies: ["pontive_session=new; Path=/", "pontive_session_rt=r; Path=/"], cookieHeader: "pontive_session=new" });
    const { event, res, nodeHeaders, headers } = fakeEvent({ headers: { cookie: "pontive_session=old" } });

    await handleRequest(auth, event);
    expect(res.getSetCookie()).toEqual(["pontive_session=new; Path=/", "pontive_session_rt=r; Path=/"]);
    expect(nodeHeaders.cookie).toBe("pontive_session=new");
    expect(headers.get("cookie")).toBe("pontive_session=new");
    expect(event.req.headers.get("cookie")).toBe("pontive_session=new");
  });

  it("leaves the cookie as sent when nothing was refreshed", async () => {
    const auth = fakeAuth({ session: SESSION, cookieHeader: "pontive_session=s" });
    const { event, nodeHeaders } = fakeEvent({ headers: { cookie: "pontive_session=s; theme=dark" } });

    await handleRequest(auth, event);
    expect(nodeHeaders.cookie).toBe("pontive_session=s; theme=dark");
  });

  it("starts the sign-in flow with a signed-out page, setting its cookies", async () => {
    const auth = fakeAuth({ session: null });
    const { event, res } = fakeEvent({ url: "http://localhost:3000/login", headers: NAVIGATE });

    await handleRequest(auth, event);
    expect(auth.prepareFlow).toHaveBeenCalledWith(event.req);
    expect(res.getSetCookie()).toEqual(["flow=1"]);
  });

  it("sends a page load through the handshake, and lets anything else go on without a session", async () => {
    const page = fakeEvent({ headers: NAVIGATE });
    expect((await handleRequest(fakeAuth({ handshake: "/api/auth/handshake?x=1" }), page.event))?.headers.get("location")).toBe(
      "/api/auth/handshake?x=1",
    );

    const fetch = fakeEvent({ headers: { "sec-fetch-mode": "cors", accept: "application/json" } });
    expect(await handleRequest(fakeAuth({ handshake: "/api/auth/handshake?x=1" }), fetch.event)).toBeUndefined();
    expect(requestContext(fetch.event)?.session).toBeNull();
  });
});

describe("isPageNavigation", () => {
  it("is a GET the browser navigates, or one that asks for HTML without saying", () => {
    expect(isPageNavigation(new Request("http://x/", { headers: { "sec-fetch-mode": "navigate" } }))).toBe(true);
    expect(isPageNavigation(new Request("http://x/", { headers: { accept: "text/html,*/*" } }))).toBe(true);
    expect(isPageNavigation(new Request("http://x/", { headers: { "sec-fetch-mode": "cors", accept: "text/html" } }))).toBe(false);
    expect(isPageNavigation(new Request("http://x/", { method: "POST", headers: { "sec-fetch-mode": "navigate" } }))).toBe(false);
  });
});
