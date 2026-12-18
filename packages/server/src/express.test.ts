// @pontive/server/express (pontive-spec 61 §6): job 1's middleware, run in a
// real Express 5 app, against a ServerAuth stub.
import express, { type Express } from "express";
import type { AddressInfo } from "node:net";
import { request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { getSession, pontiveRoutes, pontiveSession, requireBearer, requireSession } from "./express";
import type { RefreshOutcome, ServerAuth, Session } from "./server-auth";

const SESSION = { user: { id: "user_1", email: "dev@example.com" } } as unknown as Session;

/** A ServerAuth answering /api/auth/* only, recording what it was given. */
function stubAuth(overrides: Partial<ServerAuth> = {}) {
  const seen: Request[] = [];
  const auth: ServerAuth = {
    async handle(request) {
      seen.push(request);
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith("/api/auth/")) return null;
      if (pathname === "/api/auth/echo") {
        return new Response(JSON.stringify({ body: await request.text(), url: request.url }), {
          headers: { "content-type": "application/json" },
        });
      }
      const headers = new Headers({ location: "https://issuer.example/oauth2/authorize" });
      headers.append("set-cookie", "a=1; Path=/");
      headers.append("set-cookie", "b=2; Path=/");
      return new Response(null, { status: 302, headers });
    },
    getSession: async () => null,
    async refresh(request): Promise<RefreshOutcome> {
      seen.push(request);
      const cookie = request.headers.get("cookie") ?? "";
      return cookie.includes("pontive_session=")
        ? { session: SESSION, setCookies: ["pontive_session=new; Path=/; HttpOnly"], cookieHeader: "pontive_session=new" }
        : { session: null, setCookies: [], cookieHeader: cookie };
    },
    prepareFlow: async () => [],
    providerProps: async () => ({ appId: "app_1", domain: "/api/auth" }),
    ...overrides,
  };
  return { auth, seen };
}

let server: Server | undefined;
afterEach(() => server?.close());

async function serve(app: Express): Promise<string> {
  server = app.listen(0);
  await new Promise((resolve) => server!.once("listening", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

/** A request as a browser sends it: fetch may not set Host or Sec-Fetch-Mode. */
function browser(base: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method: init.method ?? "GET", headers: init.headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

describe("pontiveRoutes", () => {
  it("answers the SDK's routes, every Set-Cookie kept, and passes anything else on", async () => {
    const { auth } = stubAuth();
    const app = express();
    app.use(pontiveRoutes(auth));
    app.get("/", (_req, res) => res.send("home"));
    const base = await serve(app);

    const login = await fetch(`${base}/api/auth/login`, { redirect: "manual" });
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe("https://issuer.example/oauth2/authorize");
    expect(login.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);

    expect(await (await fetch(`${base}/`)).text()).toBe("home");
  });

  it("gives the SDK the request on its public host, and a body it reads", async () => {
    const { auth } = stubAuth();
    const app = express();
    app.use(pontiveRoutes(auth));
    const base = await serve(app);

    const response = await browser(base, "/api/auth/echo?x=1", {
      method: "POST",
      headers: { "content-type": "application/json", host: "app.example" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(JSON.parse(response.text)).toEqual({ body: '{"hello":"world"}', url: "http://app.example/api/auth/echo?x=1" });
  });

  it("leaves the body of a request that is not its own to the app's parser", async () => {
    const { auth } = stubAuth();
    const app = express();
    app.use(pontiveRoutes(auth));
    app.use(express.json());
    app.post("/orders", (req, res) => res.json(req.body));
    const base = await serve(app);

    const response = await fetch(`${base}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ item: "book" }),
    });
    expect(await response.json()).toEqual({ item: "book" });
  });

  it("rebuilds a body a parser mounted first already read", async () => {
    const { auth } = stubAuth();
    const app = express();
    app.use(express.json());
    app.use(pontiveRoutes(auth));
    const base = await serve(app);

    const response = await fetch(`${base}/api/auth/echo`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ audience: "me" }),
    });
    expect((await response.json()).body).toBe('{"audience":"me"}');
  });

  it("hands an error to Express", async () => {
    const { auth } = stubAuth({ handle: () => Promise.reject(new Error("issuer down")) });
    const app = express();
    app.use(pontiveRoutes(auth));
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).send(err.message);
    });
    const base = await serve(app);

    const response = await fetch(`${base}/api/auth/login`);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("issuer down");
  });
});

describe("pontiveSession and getSession", () => {
  it("sets the refreshed cookie beside the app's own and hands the session on", async () => {
    const { auth, seen } = stubAuth();
    const app = express();
    app.use((_req, res, next) => {
      res.setHeader("set-cookie", "theme=dark; Path=/");
      next();
    });
    app.use(pontiveSession(auth));
    app.get("/", (req, res) => res.json({ email: getSession(req)?.user.email ?? null, cookie: req.headers.cookie }));
    const base = await serve(app);

    const signedIn = await fetch(`${base}/`, { headers: { cookie: "pontive_session=old" } });
    expect(await signedIn.json()).toEqual({ email: "dev@example.com", cookie: "pontive_session=new" });
    expect(signedIn.headers.getSetCookie()).toEqual(["theme=dark; Path=/", "pontive_session=new; Path=/; HttpOnly"]);

    const signedOut = await fetch(`${base}/`);
    expect(await signedOut.json()).toEqual({ email: null });
    // A refresh never reads the body.
    expect(seen.every((request) => request.body === null)).toBe(true);
  });

  it("is null without pontiveSession", () => {
    expect(getSession({ headers: {} })).toBeNull();
  });
});

describe("requireSession", () => {
  async function app() {
    const { auth } = stubAuth();
    const app = express();
    app.use(pontiveSession(auth));
    app.get("/account", requireSession(), (_req, res) => res.send("account"));
    app.post("/account", requireSession(), (_req, res) => res.send("saved"));
    return serve(app);
  }

  it("lets a signed-in request through", async () => {
    const base = await app();
    expect(await (await fetch(`${base}/account`, { headers: { cookie: "pontive_session=old" } })).text()).toBe("account");
  });

  it("sends a signed-out page load to sign in and back", async () => {
    const base = await app();
    const response = await browser(base, "/account?tab=1", { headers: { "sec-fetch-mode": "navigate" } });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe("/api/auth/login?returnTo=%2Faccount%3Ftab%3D1");

    // A browser that sends no Sec-Fetch-Mode, by what it accepts.
    const older = await browser(base, "/account", { headers: { accept: "text/html,*/*" } });
    expect(older.status).toBe(302);
  });

  it("answers anything else signed out with a 401", async () => {
    const base = await app();
    const fetched = await fetch(`${base}/account`, { headers: { "sec-fetch-mode": "cors", accept: "application/json" } });
    expect(fetched.status).toBe(401);
    expect(await fetched.json()).toEqual({ error: "unauthenticated", message: "Sign in to continue." });

    const posted = await browser(base, "/account", { method: "POST", headers: { "sec-fetch-mode": "navigate" } });
    expect(posted.status).toBe(401);
  });
});

it("exports the resource server's middleware beside job 1's", () => {
  expect(typeof requireBearer).toBe("function");
});
