import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RefreshOutcome, Session } from "@pontive/server";

// The core is tested on its own; these tests cover only what the Next adapter
// adds on top: forwarding the refreshed cookie to the request being handled,
// appending Set-Cookie to whatever response goes out, and the app's decision.
const outcome: { value: RefreshOutcome } = { value: { session: null, setCookies: [], cookieHeader: "" } };
/** What the core's prepareFlow answers, and the requests it was asked about. */
const prepare = { cookies: [] as string[], calls: [] as Request[] };
/** The core's providerProps: its mode, and the cookie headers it was given. */
const props = { mode: undefined as "server" | undefined, calls: [] as (string | null | undefined)[] };
/** The request's cookies, as next/headers reads them; null: outside a request. */
const requestCookies = { value: "pontive_session=s1" as string | null };

/** next/cache's io(): whether this Next has it, and the order of what waited on it and what read. */
const io = { present: true, log: [] as string[] };

vi.mock("next/cache.js", () => ({
  get io() {
    return io.present
      ? async () => {
          io.log.push("io");
        }
      : undefined;
  },
}));

vi.mock("next/headers.js", () => ({
  cookies: async () => {
    if (requestCookies.value === null) throw new Error("`cookies` was called outside a request scope");
    return { toString: () => requestCookies.value };
  },
}));

vi.mock("@pontive/server", () => ({
  createServerAuth: () => ({
    handle: async (req: Request) =>
      new URL(req.url).pathname === "/api/auth/login" ? new Response(null, { status: 302 }) : null,
    getSession: async () => {
      io.log.push("session");
      return null;
    },
    refresh: async () => outcome.value,
    prepareFlow: async (req: Request) => {
      prepare.calls.push(req);
      return prepare.cookies;
    },
    providerProps: async (cookieHeader?: string | null) => {
      io.log.push("providerProps");
      props.calls.push(cookieHeader);
      return {
        appId: "app_1",
        domain: "https://i.example",
        claimUrl: "/api/auth/claim",
        ...(props.mode ? { mode: props.mode } : {}),
        ...(cookieHeader !== undefined ? { session: null } : {}),
      };
    },
  }),
}));

const { pontiveAuth } = await import("./auth");
const { ServerPropsProvider } = await import("@pontive/nextjs");

const session: Session = {
  user: { id: "user_1", emailVerified: true },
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
  io.present = true;
  io.log = [];
  outcome.value = { session, setCookies: [], cookieHeader: "pontive_session=old" };
  prepare.cookies = [];
  prepare.calls = [];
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
  beforeEach(() => {
    props.mode = undefined;
    props.calls = [];
    requestCookies.value = "pontive_session=s1";
  });

  it("hands the provider's props from the server, claim route included, reading no cookies in browser mode", async () => {
    expect(await pontiveAuth().providerProps()).toEqual({ appId: "app_1", domain: "https://i.example", claimUrl: "/api/auth/claim" });
    expect(props.calls).toEqual([undefined]);
  });

  it("gives the core the request's cookies in server mode, for the session the signed-in widgets read", async () => {
    props.mode = "server";

    expect(await pontiveAuth().providerProps()).toMatchObject({ mode: "server", session: null });
    expect(props.calls).toEqual([undefined, "pontive_session=s1"]);
  });

  it("gives no session outside a request, where there are no cookies to read", async () => {
    props.mode = "server";
    requestCookies.value = null;

    expect(await pontiveAuth().providerProps()).not.toHaveProperty("session");
    expect(props.calls).toEqual([undefined]);
  });
});

describe("pontiveAuth().middleware and the flow started with the page (pontive-spec 52 §14.3)", () => {
  const started = [
    "__Host-pontive_authflow_session_signin=f1; Path=/; Secure; HttpOnly",
    "pontive_session_tx=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure",
    "__Host-pontive_prepared_start=p; Path=/; SameSite=Lax; Max-Age=120; Secure",
  ];

  it("asks the core for a signed-out request it lets through, and sets what it answers after its own cookies", async () => {
    outcome.value = { session: null, setCookies: ["pontive_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"], cookieHeader: "" };
    prepare.cookies = started;

    const res = await pontiveAuth(config).middleware(req("/login"), () => undefined);

    expect(prepare.calls).toHaveLength(1);
    expect(new URL(prepare.calls[0].url).pathname).toBe("/login");
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.getSetCookie()).toEqual([...outcome.value.setCookies, ...started]);
  });

  it("asks nothing for a signed-in request, or one the app answers itself", async () => {
    prepare.cookies = started;

    await pontiveAuth(config).middleware(req("/login"));
    outcome.value = { session: null, setCookies: [], cookieHeader: "" };
    const redirected = await pontiveAuth(config).middleware(req("/projects"), () => Response.redirect("https://app.example/login", 307));

    expect(prepare.calls).toHaveLength(0);
    expect(redirected.headers.getSetCookie()).toEqual([]);
  });
});

describe("pontiveAuth().Provider (Cache Components, pontive-spec 61 §6)", () => {
  beforeEach(() => {
    props.mode = undefined;
    props.calls = [];
    requestCookies.value = "pontive_session=s1";
  });

  it("renders the client half with the app's props and the server's as a promise it does not wait for", async () => {
    const page = "the page";
    const element = pontiveAuth(config).Provider({ theme: "none", children: page });

    expect(element.type).toBe(ServerPropsProvider);
    const given = element.props as { theme?: string; children?: unknown; serverProps: Promise<unknown> };
    expect(given.theme).toBe("none");
    expect(given.children).toBe(page);
    expect(given.serverProps).toBeInstanceOf(Promise);
    await expect(given.serverProps).resolves.toMatchObject({ appId: "app_1", domain: "https://i.example" });
  });

  it("reads the server's props for the request, the session among them in server mode", async () => {
    props.mode = "server";
    const element = pontiveAuth(config).Provider({});

    await expect((element.props as { serverProps: Promise<unknown> }).serverProps).resolves.toMatchObject({ mode: "server", session: null });
    expect(props.calls).toContain("pontive_session=s1");
  });
});

describe("reads that need the request wait for it (io(), Cache Components)", () => {
  beforeEach(() => {
    props.mode = undefined;
    requestCookies.value = "pontive_session=s1";
  });

  it("auth() reads the session only after io()", async () => {
    await pontiveAuth(config).auth();
    expect(io.log).toEqual(["io", "session"]);
  });

  it("providerProps() reads only after io()", async () => {
    await pontiveAuth(config).providerProps();
    expect(io.log[0]).toBe("io");
    expect(io.log).toContain("providerProps");
  });

  it("goes straight on where Next has no io() (Next 15)", async () => {
    io.present = false;
    await expect(pontiveAuth(config).auth()).resolves.toBeNull();
    await expect(pontiveAuth(config).providerProps()).resolves.toMatchObject({ appId: "app_1" });
    expect(io.log).not.toContain("io");
  });
});

