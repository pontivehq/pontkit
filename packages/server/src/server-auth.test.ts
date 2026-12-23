import { randomBytes } from "node:crypto";
import { inflateSync } from "node:zlib";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetOidcCaches } from "./oidc";
import { unseal } from "./seal";
import { createServerAuth } from "./auth";
import type { ServerAuth } from "./server-auth";

const ISSUER = "https://acme.auth.example";
const ORIGIN = "https://app.example";
const CLIENT_ID = "app_1";
const SECRET = "csk_secret";
const SESSION_SECRET = "a".repeat(40);

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
});

/** A fake issuer: discovery, JWKS and a token endpoint that rotates refresh tokens. */
class FakeIssuer {
  nonce = "";
  refreshCalls = 0;
  tokenCalls: { body: URLSearchParams; authorization: string | null }[] = [];
  generation = 0;
  refreshStatus = 200;
  accessTtl = 900;
  /** Organizations the user can act in, with their roles there. */
  memberships: Record<string, string[]> = {};
  /** When set, access tokens are JWTs carrying these claims (a claims template's); otherwise opaque. */
  accessClaims: Record<string, unknown> | undefined;
  /** Whether discovery names the pushed authorization request and revocation endpoints. */
  par = true;
  parCalls: { body: URLSearchParams; authorization: string | null }[] = [];
  /** The PAR endpoint's answer: 201 with a request_uri, or this refusal. */
  parRefusal: { status: number; error: string; error_description: string } | undefined;
  revokeCalls: { body: URLSearchParams; authorization: string | null }[] = [];
  /** The frontend API's flow starts, as the SDK sent them on. */
  startCalls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  /** How many starts in a row to refuse as identity-svc does a spent request_uri. */
  refuseRequestUris = 0;
  /** A start's refusal for any other reason. */
  startRefusal: { status: number; code: string; message: string } | undefined;
  /** Starts that never answer. */
  hangStarts = false;
  /** The start's answer, in place of the first screen. */
  startAnswer: unknown;
  /** The issuer's session id, the id token's `sid`. */
  sid = "sess_1";
  /** A refresh naming a resource (a widget token): the scopes its answer carries, or its refusal. */
  widgetScopes = "pontive:me:read pontive:me:manage";
  widgetRefusal: { status: number; error: string } | undefined;
  /** False: an issuer from before `token_organization_id`, which ignores it. */
  knowsTokenOrganization = true;
  /** The instance's runtime config, or none (404). */
  runtimeConfig: Record<string, unknown> | undefined;

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url.startsWith(`${ISSUER}/v1/frontend/authflows/`) && url.endsWith("/start")) {
      this.startCalls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      if (this.hangStarts) return new Promise<Response>(() => {});
      if (this.refuseRequestUris > 0) {
        this.refuseRequestUris--;
        return Response.json(
          { error: { code: "invalid_request", message: "invalid_request_uri: the request_uri was spent" } },
          { status: 400 },
        );
      }
      if (this.startRefusal) {
        const { status, code, message } = this.startRefusal;
        return Response.json({ error: { code, message } }, { status });
      }
      const headers = new Headers({ "content-type": "application/json" });
      headers.append("set-cookie", "__Host-pontive_authflow_session_signin=f1; Path=/; Secure; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
      return new Response(JSON.stringify(this.startAnswer ?? { state: "signin-view" }), { status: 201, headers });
    }

    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth2/authorize`,
        token_endpoint: `${ISSUER}/oauth2/token`,
        jwks_uri: `${ISSUER}/jwks.json`,
        end_session_endpoint: `${ISSUER}/oauth2/logout`,
        ...(this.par
          ? { pushed_authorization_request_endpoint: `${ISSUER}/oauth2/par`, revocation_endpoint: `${ISSUER}/oauth2/revoke` }
          : {}),
      });
    }

    if (url === `${ISSUER}/oauth2/par`) {
      const body = new URLSearchParams(init?.body as URLSearchParams);
      this.parCalls.push({ body, authorization: new Headers(init?.headers).get("authorization") });
      if (this.parRefusal) {
        const { status, ...error } = this.parRefusal;
        return Response.json(error, { status });
      }
      return Response.json({ request_uri: `urn:ietf:params:oauth:request_uri:r${this.parCalls.length}`, expires_in: 90 }, { status: 201 });
    }

    if (url === `${ISSUER}/oauth2/revoke`) {
      const body = new URLSearchParams(init?.body as URLSearchParams);
      this.revokeCalls.push({ body, authorization: new Headers(init?.headers).get("authorization") });
      return new Response(null, { status: 200 });
    }

    if (url === `${ISSUER}/jwks.json`) return Response.json({ keys: [publicJwk] });

    if (url === `${ISSUER}/v1/frontend/runtime-config`) {
      return this.runtimeConfig
        ? Response.json(this.runtimeConfig, { headers: { "cache-control": "public, max-age=60" } })
        : new Response("not found", { status: 404 });
    }

    if (url === `${ISSUER}/oauth2/token`) {
      const body = new URLSearchParams(init?.body as URLSearchParams);
      const authorization = new Headers(init?.headers).get("authorization");
      this.tokenCalls.push({ body, authorization });

      if (body.get("grant_type") === "authorization_code") return Response.json(await this.issue(true));

      this.refreshCalls++;
      // Let concurrent callers pile up behind the first before it answers.
      await new Promise((r) => setTimeout(r, 20));
      if (this.refreshStatus !== 200) {
        return Response.json({ error: "invalid_grant", error_description: "nope" }, { status: this.refreshStatus });
      }

      if (body.get("resource")) {
        if (this.widgetRefusal) {
          return Response.json({ error: this.widgetRefusal.error, error_description: "no" }, { status: this.widgetRefusal.status });
        }
        const named = this.knowsTokenOrganization ? body.get("token_organization_id") : null;
        if (named && !this.memberships[named]) {
          return Response.json(
            { error: "invalid_request", error_description: "the user is not a member of that organization" },
            { status: 400 },
          );
        }
        this.generation++;
        return Response.json({
          access_token: named ? await this.claimsToken({ org_id: named }) : `wt_${this.generation}`,
          refresh_token: `rt_${this.generation}`,
          token_type: "Bearer",
          expires_in: 600,
          scope: this.widgetScopes,
        });
      }

      const organization = body.get("organization_id");
      if (organization) {
        const roles = this.memberships[organization];
        if (!roles) {
          return Response.json(
            { error: "invalid_request", error_description: "the user is not a member of that organization" },
            { status: 400 },
          );
        }

        return Response.json({ ...(await this.issue(false)), access_token: await this.orgToken(organization, roles) });
      }

      return Response.json(await this.issue(false));
    }

    return new Response("not found", { status: 404 });
  };

  /** An access token acting in an organization, the shape identity-svc issues. */
  async orgToken(organization: string, roles: string[]) {
    return new SignJWT({ org_id: organization, roles, permissions: ["member:manage"] })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("user_1")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);
  }

  /** An access token carrying `claims` beside the standard ones. */
  async claimsToken(claims: Record<string, unknown>) {
    return new SignJWT({ ...claims, generation: this.generation })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience(CLIENT_ID)
      .setSubject("user_1")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);
  }

  private async issue(withIdToken: boolean) {
    this.generation++;
    const out: Record<string, unknown> = {
      access_token: this.accessClaims ? await this.claimsToken(this.accessClaims) : `at_${this.generation}`,
      refresh_token: `rt_${this.generation}`,
      token_type: "Bearer",
      expires_in: this.accessTtl,
    };

    if (withIdToken) {
      out.id_token = await new SignJWT({ nonce: this.nonce, email: "jane@acme.test", name: "Jane", email_verified: true, sid: this.sid })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .setSubject("user_1")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    }

    return out;
  }
}

/** A browser's cookie jar, applying Set-Cookie headers the way a browser would. */
class Jar {
  cookies = new Map<string, string>();

  apply(setCookies: string[]) {
    for (const header of setCookies) {
      const [pair, ...attrs] = header.split("; ");
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const maxAge = attrs.find((a) => a.startsWith("Max-Age="));
      if (maxAge === "Max-Age=0") this.cookies.delete(name);
      else this.cookies.set(name, pair.slice(eq + 1));
    }
  }

  applyResponse(res: Response) {
    this.apply(res.headers.getSetCookie());
  }

  header(): string {
    return [...this.cookies].map(([n, v]) => `${n}=${v}`).join("; ");
  }
}

function request(path: string, jar: Jar, method = "GET"): Request {
  return new Request(`${ORIGIN}${path}`, { method, headers: { cookie: jar.header() } });
}

/** Where a callback no sign-in here started lands, in an app with no sign-in page of its own. */
const INVALID_STATE = `${ORIGIN}/api/auth/error?error=invalid_state`;

let issuer: FakeIssuer;
let auth: ServerAuth;
let warnings: string[];

function makeAuth(extra: Partial<Parameters<typeof createServerAuth>[0]> = {}) {
  return createServerAuth({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    sessionSecret: SESSION_SECRET,
    baseUrl: ORIGIN,
    fetch: issuer.fetch,
    logger: { warn: (...args: unknown[]) => void warnings.push(args.join(" ")) },
    ...extra,
  });
}

async function signIn(jar: Jar, returnTo = "/projects"): Promise<Response> {
  const start = await auth.handle(request(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`, jar));
  jar.applyResponse(start!);

  const authorize = new URL(start!.headers.get("location")!);
  issuer.nonce = authorize.searchParams.get("nonce")!;

  const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${authorize.searchParams.get("state")}`, jar));
  jar.applyResponse(cb!);

  return cb!;
}

beforeEach(() => {
  resetOidcCaches();
  issuer = new FakeIssuer();
  warnings = [];
  auth = makeAuth();
});

describe("sign-in", () => {
  it("runs code + PKCE, authenticates with the secret, and seals a session", async () => {
    const jar = new Jar();
    const start = await auth.handle(request("/api/auth/login?returnTo=/projects", jar));

    const authorize = new URL(start!.headers.get("location")!);
    expect(authorize.origin + authorize.pathname).toBe(`${ISSUER}/oauth2/authorize`);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);

    const cb = await signIn(new Jar());
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe(`${ORIGIN}/projects`);

    const exchange = issuer.tokenCalls.find((c) => c.body.get("grant_type") === "authorization_code")!;
    expect(exchange.authorization).toBe(`Basic ${btoa(`${CLIENT_ID}:${SECRET}`)}`);
    expect(exchange.body.get("code_verifier")).toBeTruthy();
  });

  it("gives the app the user and the access token, never the refresh token", async () => {
    const jar = new Jar();
    await signIn(jar);

    const session = await auth.getSession(jar.header());
    expect(session?.user).toMatchObject({ id: "user_1", email: "jane@acme.test", name: "Jane", emailVerified: true });
    expect(session?.accessToken).toBe("at_1");
    expect(session?.sessionId).toBe("sess_1");
    expect(session).not.toHaveProperty("refreshToken");

    // Nothing readable in the cookie either.
    expect(jar.header()).not.toContain("rt_1");
    expect(jar.header()).not.toContain("at_1");
  });

  it("refuses a callback whose state does not match", async () => {
    const jar = new Jar();
    jar.applyResponse((await auth.handle(request("/api/auth/login", jar)))!);

    const cb = await auth.handle(request("/api/auth/callback?code=c1&state=forged", jar));
    expect(cb!.headers.get("location")).toBe(INVALID_STATE);
    expect(issuer.tokenCalls).toHaveLength(0);
  });

  it("sends a failed hosted sign-in to the SDK's error page, which says what to do and never echoes the description", async () => {
    const jar = new Jar();
    const start = await auth.handle(request("/api/auth/login?returnTo=/projects", jar));
    jar.applyResponse(start!);
    const state = new URL(start!.headers.get("location")!).searchParams.get("state");

    const cb = await auth.handle(
      request(`/api/auth/callback?error=invalid_scope&error_description=${encodeURIComponent("scope not allowed: offline_access <b>x</b>")}&state=${state}`, jar),
    );
    expect(cb!.headers.get("location")).toBe(`${ORIGIN}/api/auth/error?error=invalid_scope&returnTo=%2Fprojects`);
    expect(warnings.join("\n")).toContain('"invalid_scope": "scope not allowed: offline_access <b>x</b>"');

    const page = (await auth.handle(request("/api/auth/error?error=invalid_scope&returnTo=%2Fprojects", new Jar())))!;
    expect(page.status).toBe(400);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain("This app can't sign you in right now. Contact support.");
    expect(html).toContain("Error code: invalid_scope");
    expect(html).toContain(`href="${ORIGIN}/api/auth/login?returnTo=%2Fprojects"`);
    expect(html).not.toContain("offline_access");
  });

  it("words the error page by its code, and shows no code it does not know the shape of", async () => {
    const text = async (query: string) => (await (await auth.handle(request(`/api/auth/error?${query}`, new Jar())))!.text());

    expect(await text("error=access_denied")).toContain("Access wasn't granted.");
    expect(await text("error=invalid_state")).toContain("The sign-in expired or was started in another tab. Try again.");
    expect(await text("error=temporarily_unavailable")).toContain("Try again in a few minutes.");
    const forged = await text(`error=${encodeURIComponent("<script>alert(1)</script>")}&returnTo=${encodeURIComponent("//evil.example")}`);
    expect(forged).toContain("Error code: unknown");
    expect(forged).not.toContain("<script>");
    expect(forged).not.toContain("evil.example");
  });

  it("sends a failed sign-in to the app's own sign-in page when it names one", async () => {
    auth = makeAuth({ signInPath: "/sign-in" });
    const jar = new Jar();
    jar.applyResponse((await auth.handle(request("/api/auth/login", jar)))!);

    const cb = await auth.handle(request("/api/auth/callback?error=access_denied", jar));
    expect(cb!.headers.get("location")).toBe(`${ORIGIN}/sign-in?error=access_denied`);
  });

  it("never returns to another origin after sign-in", async () => {
    const cb = await signIn(new Jar(), "//evil.example/steal");
    expect(cb.headers.get("location")).toBe(`${ORIGIN}/`);
  });
});

describe("signing in for the app's API", () => {
  it("names the API as the resource and asks for its scopes beside the others", async () => {
    auth = makeAuth({ api: { resource: "api://acme", scopes: ["read", "write"] } });
    const start = await auth.handle(request("/api/auth/login", new Jar()));
    const authorize = new URL(start!.headers.get("location")!);

    expect(authorize.searchParams.get("resource")).toBe("api://acme");
    expect(authorize.searchParams.get("scope")).toBe("openid email profile pontive:me:read pontive:me:manage read write");
  });

  it("refreshes for the same API, naming no other", async () => {
    auth = makeAuth({ api: { resource: "api://acme", scopes: ["read"] } });
    await signIn(new Jar());
    expect(issuer.tokenCalls.find((c) => c.body.get("grant_type") === "authorization_code")!.body.has("resource")).toBe(false);
  });

  it("asks for each scope once, and refuses an API with no identifier or a bad scope", () => {
    expect(() => makeAuth({ scopes: "openid read", api: { resource: "api://acme", scopes: ["read"] } })).not.toThrow();
    expect(() => makeAuth({ api: { resource: "" } })).toThrow(/api\.resource is required/);
    expect(() => makeAuth({ api: { resource: undefined } })).toThrow(/api\.resource is required/);
    expect(() => makeAuth({ api: { resource: "api://acme", scopes: ["read write"] } })).toThrow(/not a scope/);
  });

  it("leaves a sign-in that names no API as it was", async () => {
    const start = await auth.handle(request("/api/auth/login", new Jar()));
    expect(new URL(start!.headers.get("location")!).searchParams.has("resource")).toBe(false);
  });
});

describe("refresh", () => {
  it("leaves a fresh session alone", async () => {
    const jar = new Jar();
    await signIn(jar);

    const out = await auth.refresh(request("/projects", jar));
    expect(out.session?.accessToken).toBe("at_1");
    expect(out.setCookies).toEqual([]);
    expect(issuer.refreshCalls).toBe(0);
  });

  it("spends the refresh token once for any number of concurrent requests", async () => {
    issuer.accessTtl = 30; // inside the 60 s skew: due for refresh at once
    const jar = new Jar();
    await signIn(jar);

    const outcomes = await Promise.all(Array.from({ length: 5 }, () => auth.refresh(request("/projects", jar))));

    expect(issuer.refreshCalls).toBe(1);
    for (const out of outcomes) expect(out.session?.accessToken).toBe("at_2");

    // The request's own view carries the new session, for the page it renders.
    expect((await auth.getSession(outcomes[0].cookieHeader))?.accessToken).toBe("at_2");
  });

  it("hands a late request still holding the old cookie the same result", async () => {
    issuer.accessTtl = 30;
    const jar = new Jar();
    await signIn(jar);
    const staleCookie = jar.header();

    const first = await auth.refresh(request("/projects", jar));
    jar.apply(first.setCookies);

    const late = await auth.refresh(new Request(`${ORIGIN}/projects`, { headers: { cookie: staleCookie } }));
    expect(issuer.refreshCalls).toBe(1);
    expect(late.session?.accessToken).toBe("at_2");
  });

  it("signs out when the issuer refuses the refresh token", async () => {
    issuer.accessTtl = 30;
    issuer.refreshStatus = 400;
    const jar = new Jar();
    await signIn(jar);

    const out = await auth.refresh(request("/projects", jar));
    jar.apply(out.setCookies);

    expect(out.session).toBeNull();
    expect(jar.cookies.has("pontive_session")).toBe(false);
    expect(warnings.some((w) => w.includes("invalid_grant"))).toBe(true);
  });

  it("keeps the session through a transient failure and retries next time", async () => {
    issuer.accessTtl = 30;
    issuer.refreshStatus = 503;
    const jar = new Jar();
    await signIn(jar);

    const failed = await auth.refresh(request("/projects", jar));
    expect(failed.session?.accessToken).toBe("at_1"); // still inside its lifetime
    expect(failed.setCookies).toEqual([]);

    issuer.refreshStatus = 200;
    const retried = await auth.refresh(request("/projects", jar));
    expect(retried.session?.accessToken).toBe("at_2");
    expect(issuer.refreshCalls).toBe(2);
  });

  it("leaves its own routes alone, so sign-out does not spend a refresh first", async () => {
    issuer.accessTtl = 30; // due for refresh
    const jar = new Jar();
    await signIn(jar);

    const out = await auth.refresh(request("/api/auth/logout", jar, "POST"));
    expect(issuer.refreshCalls).toBe(0);
    expect(out.setCookies).toEqual([]);
    expect(out.session?.accessToken).toBe("at_1");
  });

  it("stores the rotated refresh token, so the next refresh spends the new one", async () => {
    issuer.accessTtl = 30;
    const jar = new Jar();
    await signIn(jar);

    jar.apply((await auth.refresh(request("/projects", jar))).setCookies);
    jar.apply((await auth.refresh(request("/projects", jar))).setCookies);

    const presented = issuer.tokenCalls.filter((c) => c.body.get("grant_type") === "refresh_token").map((c) => c.body.get("refresh_token"));
    expect(presented).toEqual(["rt_1", "rt_2"]);
  });
});

describe("getSession", () => {
  it("returns null, with a pointer to the middleware, once the access token has expired", async () => {
    issuer.accessTtl = -1;
    const jar = new Jar();
    await signIn(jar);

    expect(await auth.getSession(jar.header())).toBeNull();
    expect(warnings.some((w) => w.includes("middleware"))).toBe(true);
  });

  it("reads a session sealed across several cookies", async () => {
    const big = "x".repeat(9000);
    const original = issuer.fetch;
    issuer.fetch = async (input, init) => {
      const res = await original(input, init);
      if (typeof input === "string" && input.endsWith("/oauth2/token")) {
        const body = await res.json();
        return Response.json({ ...body, access_token: big });
      }
      return res;
    };
    auth = makeAuth();

    const jar = new Jar();
    await signIn(jar);

    expect(jar.cookies.has("pontive_session.1")).toBe(true);
    expect((await auth.getSession(jar.header()))?.accessToken).toBe(big);
  });
});

describe("logout", () => {
  it("clears the session and ends the issuer's session with its sid", async () => {
    const jar = new Jar();
    await signIn(jar);

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    jar.applyResponse(res!);

    const location = new URL(res!.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth2/logout`);
    expect(location.searchParams.get("logout_hint")).toBe("sess_1");
    // The home page by default: an app needs no page of its own for it.
    expect(location.searchParams.get("post_logout_redirect_uri")).toBe(`${ORIGIN}/`);
    expect(jar.cookies.has("pontive_session")).toBe(false);
  });

  it("lands where afterSignOutPath says", async () => {
    auth = makeAuth({ afterSignOutPath: "/goodbye" });
    const jar = new Jar();
    await signIn(jar);

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    const location = new URL(res!.headers.get("location")!);
    expect(location.searchParams.get("post_logout_redirect_uri")).toBe(`${ORIGIN}/goodbye`);
  });
});

describe("embedded sign-in (pontive-spec 52)", () => {
  const BASIC = `Basic ${btoa(`${CLIENT_ID}:${SECRET}`)}`;
  const TX = "pontive_session_tx=";

  /** The page's same-origin start of a flow, through the SDK's route: one request (pontive-spec 52 §14.2). */
  function start(
    asked: Record<string, unknown> | undefined,
    jar: Jar,
    headers: Record<string, string> = { "sec-fetch-site": "same-origin" },
    body?: string,
  ) {
    const sent = body ?? JSON.stringify({ app_id: CLIENT_ID, flow_id: "f1", ...(asked ? { authorization_request: asked } : {}) });
    return auth.handle(
      new Request(`${ORIGIN}/api/auth/v1/frontend/authflows/signin/start`, {
        method: "POST",
        headers: { cookie: jar.header(), "content-type": "application/json", ...headers },
        body: sent,
      }),
    );
  }

  /** The flow completes at the issuer, which redirects the page to the callback with the code. */
  async function signInEmbedded(jar: Jar, asked: Record<string, unknown> = { return_to: "/projects" }): Promise<Response> {
    const res = await start(asked, jar);
    jar.applyResponse(res!);
    const pushed = issuer.parCalls.at(-1)!.body;
    issuer.nonce = pushed.get("nonce")!;

    const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${pushed.get("state")}&iss=${encodeURIComponent(ISSUER)}`, jar));
    jar.applyResponse(cb!);
    return cb!;
  }

  it("pushes the app's API as the resource when it signs in for one", async () => {
    auth = makeAuth({ api: { resource: "api://acme", scopes: ["read"] } });
    await start({ return_to: "/projects" }, new Jar());
    const pushed = issuer.parCalls.at(-1)!.body;

    expect(pushed.get("resource")).toBe("api://acme");
    expect(pushed.get("scope")).toBe("openid email profile pontive:me:read pontive:me:manage read");
  });

  it("pushes the authorization request with the secret and starts the flow bound to it", async () => {
    const jar = new Jar();
    jar.apply(["pontive_session=s0", "__Host-pontive_authflow_session_signin=f0"]);
    const asked = { return_to: "/projects", organization_id: "org_1", login_hint: "jane@acme.test", invite_token: "inv_1" };
    const res = await start(asked, jar);

    // The auth server's answer, as it gave it.
    expect(res!.status).toBe(201);
    expect(await res!.json()).toEqual({ state: "signin-view" });

    const { body, authorization } = issuer.parCalls[0];
    expect(authorization).toBe(BASIC);
    expect(Object.fromEntries(body)).toMatchObject({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/api/auth/callback`,
      scope: "openid email profile pontive:me:read pontive:me:manage",
      code_challenge_method: "S256",
      organization_id: "org_1",
      login_hint: "jane@acme.test",
      invite_token: "inv_1",
      // Where this route forwards the frontend API: the flow's emailed links land there.
      auth_base_url: `${ORIGIN}/api/auth`,
    });
    for (const key of ["state", "nonce", "code_challenge"]) expect(body.get(key)).toBeTruthy();
    // The verifier stays on the server, sealed in the transaction cookie.
    expect(body.has("code_verifier")).toBe(false);

    // The start, sent on bound to the request: the page's values out, request_uri in.
    expect(issuer.startCalls).toHaveLength(1);
    const sent = issuer.startCalls[0];
    expect(sent.url).toBe(`${ISSUER}/v1/frontend/authflows/signin/start`);
    expect(sent.body).toEqual({ app_id: CLIENT_ID, flow_id: "f1", request_uri: "urn:ietf:params:oauth:request_uri:r1" });
    // By the forwarder's rules: the flow cookie goes, the app's own session does not.
    expect(sent.headers.get("cookie")).toBe("__Host-pontive_authflow_session_signin=f0");

    // The flow cookie the auth server set, untouched, and the sign-in's transaction.
    const cookies = res!.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toBe("__Host-pontive_authflow_session_signin=f1; Path=/; Secure; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
    expect(cookies[1].startsWith(TX) && cookies[1].includes("HttpOnly")).toBe(true);
  });

  it("pushes exactly what the hosted sign-in's authorization URL carries, plus auth_base_url", async () => {
    const jar = new Jar();
    const hosted = await auth.handle(request("/api/auth/login?organization_id=org_1&login_hint=jane%40acme.test&invite_token=inv_1", jar));
    const sent = [...new URL(hosted!.headers.get("location")!).searchParams.keys()];

    await start({ organization_id: "org_1", login_hint: "jane@acme.test", invite_token: "inv_1" }, new Jar());
    const pushed = [...issuer.parCalls[0].body.keys()];

    expect(sent).toContain("invite_token");
    expect(pushed).toEqual([...sent, "auth_base_url"]);
  });

  it("takes only the four strings from authorization_request, and nothing that would widen the request", async () => {
    await start({ organization_id: "org_1", return_to: 5, scope: "openid admin", redirect_uri: "https://evil.example/cb" }, new Jar());

    const pushed = issuer.parCalls[0].body;
    expect(pushed.get("organization_id")).toBe("org_1");
    expect(pushed.get("scope")).toBe("openid email profile pontive:me:read pontive:me:manage");
    expect(pushed.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
  });

  it("signs in through the callback, returning to return_to, and the session is the same as a hosted one", async () => {
    const jar = new Jar();
    const cb = await signInEmbedded(jar);

    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe(`${ORIGIN}/projects`);
    const exchange = issuer.tokenCalls.find((c) => c.body.get("grant_type") === "authorization_code")!;
    expect(exchange.authorization).toBe(BASIC);
    expect(exchange.body.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(exchange.body.get("code_verifier")).toBeTruthy();

    const session = await auth.getSession(jar.header());
    expect(session?.user.id).toBe("user_1");
    expect(session).not.toHaveProperty("embedded");
    expect(session).not.toHaveProperty("refreshToken");
  });

  it("falls back to afterSignInPath, and never returns to another origin", async () => {
    expect((await signInEmbedded(new Jar(), {})).headers.get("location")).toBe(`${ORIGIN}/`);
    expect((await signInEmbedded(new Jar(), { return_to: "//evil.example/steal" })).headers.get("location")).toBe(`${ORIGIN}/`);
  });

  it("pushes once more when the start refuses its request_uri, and the flow is bound to the second", async () => {
    issuer.refuseRequestUris = 1;
    const jar = new Jar();
    const res = await start({ return_to: "/projects" }, jar);

    expect(res!.status).toBe(201);
    expect(issuer.parCalls).toHaveLength(2);
    expect(issuer.startCalls.map((c) => c.body.request_uri)).toEqual([
      "urn:ietf:params:oauth:request_uri:r1",
      "urn:ietf:params:oauth:request_uri:r2",
    ]);

    // The transaction is the second request's: its callback signs in.
    jar.applyResponse(res!);
    const pushed = issuer.parCalls[1].body;
    issuer.nonce = pushed.get("nonce")!;
    const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${pushed.get("state")}&iss=${encodeURIComponent(ISSUER)}`, jar));
    expect(cb!.headers.get("location")).toBe(`${ORIGIN}/projects`);
  });

  it("passes a second refusal on, with no transaction", async () => {
    issuer.refuseRequestUris = 2;
    const res = await start({}, new Jar());

    expect(res!.status).toBe(400);
    expect(await res!.json()).toEqual({ error: { code: "invalid_request", message: "invalid_request_uri: the request_uri was spent" } });
    expect(issuer.parCalls).toHaveLength(2);
    expect(issuer.startCalls).toHaveLength(2);
    expect(res!.headers.getSetCookie()).toEqual([]);
  });

  it("passes any other refusal on as it came, pushing no more and setting no transaction", async () => {
    issuer.startRefusal = { status: 403, code: "origin_not_allowed", message: "the origin is not allowed" };
    const res = await start({}, new Jar());

    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ error: { code: "origin_not_allowed", message: "the origin is not allowed" } });
    expect(issuer.parCalls).toHaveLength(1);
    expect(res!.headers.getSetCookie()).toEqual([]);
  });

  it("refuses a start that is not a JSON object, pushing nothing", async () => {
    for (const body of ["not json", "[1]", "null"]) {
      const res = await start(undefined, new Jar(), { "sec-fetch-site": "same-origin" }, body);
      expect(res!.status, body).toBe(400);
    }
    expect(issuer.parCalls).toHaveLength(0);
    expect(issuer.startCalls).toHaveLength(0);
  });

  it("accepts a matching Origin when the browser sends no Sec-Fetch-Site", async () => {
    const res = await start({}, new Jar(), { origin: ORIGIN });
    expect(res!.status).toBe(201);
  });

  it("refuses a request from another site, or one that says nothing, pushing and starting nothing", async () => {
    const refused: Record<string, string>[] = [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "none" },
      { origin: "https://evil.example" },
      {},
    ];
    for (const headers of refused) {
      const res = await start({}, new Jar(), headers);
      expect(res!.status).toBe(403);
      expect(res!.headers.getSetCookie()).toEqual([]);
    }
    expect(issuer.parCalls).toHaveLength(0);
    expect(issuer.startCalls).toHaveLength(0);
  });

  it("answers 501 with a clear error when the issuer offers no pushed authorization requests", async () => {
    issuer.par = false;
    const res = await start({}, new Jar());

    expect(res!.status).toBe(501);
    expect(await res!.json()).toMatchObject({ error: "par_unsupported" });
    expect(res!.headers.getSetCookie()).toEqual([]);
    expect(issuer.startCalls).toHaveLength(0);
  });

  it("passes the issuer's refusal of the push on as a 502, starting nothing", async () => {
    issuer.parRefusal = { status: 400, error: "invalid_request", error_description: "redirect_uri is not registered" };
    const res = await start({}, new Jar());

    expect(res!.status).toBe(502);
    expect(await res!.json()).toEqual({ error: "invalid_request", error_description: "redirect_uri is not registered" });
    expect(res!.headers.getSetCookie()).toEqual([]);
    expect(issuer.startCalls).toHaveLength(0);
    expect(warnings.some((w) => w.includes("invalid_request"))).toBe(true);
  });

  it("is not offered on a builder preview, which signs in through the hosted preview callback", async () => {
    auth = makeAuth({ baseUrl: "https://abc.lovableproject.com" });
    const res = await auth.handle(
      new Request("https://abc.lovableproject.com/api/auth/v1/frontend/authflows/signin/start", {
        method: "POST",
        headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: "{}",
      }),
    );

    expect(res!.status).toBe(501);
    expect(await res!.json()).toMatchObject({ error: "unsupported_on_preview" });
    expect(issuer.parCalls).toHaveLength(0);
  });

  it("has no authorization-request route any more", async () => {
    const res = await auth.handle(
      new Request(`${ORIGIN}/api/auth/authorization-request`, { headers: { "sec-fetch-site": "same-origin" } }),
    );
    expect(res).toBeNull();
    expect(issuer.parCalls).toHaveLength(0);
  });

  it("logs out by revoking the refresh token with the secret, without the end-session endpoint", async () => {
    const jar = new Jar();
    await signInEmbedded(jar);

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    jar.applyResponse(res!);

    expect(res!.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(jar.cookies.has("pontive_session")).toBe(false);
    expect(issuer.revokeCalls).toHaveLength(1);
    expect(issuer.revokeCalls[0].authorization).toBe(BASIC);
    expect(Object.fromEntries(issuer.revokeCalls[0].body)).toEqual({ token: "rt_1", token_type_hint: "refresh_token", client_id: CLIENT_ID });
  });

  it("revokes the rotated refresh token after a refresh", async () => {
    issuer.accessTtl = 30;
    const jar = new Jar();
    await signInEmbedded(jar);
    jar.apply((await auth.refresh(request("/projects", jar))).setCookies);

    await auth.handle(request("/api/auth/logout", jar, "POST"));

    expect(issuer.revokeCalls[0].body.get("token")).toBe("rt_2");
  });

  it("still signs out locally when the issuer can't be reached to revoke", async () => {
    const jar = new Jar();
    await signInEmbedded(jar);
    const reachable = issuer.fetch;
    auth = makeAuth({
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/oauth2/revoke")) throw new TypeError("fetch failed");
        return reachable(input, init);
      },
    });

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    jar.applyResponse(res!);

    expect(res!.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(jar.cookies.has("pontive_session")).toBe(false);
    expect(warnings.some((w) => w.includes("revoke"))).toBe(true);
  });

  it("leaves a hosted sign-in's logout as it was: the end-session endpoint, no revocation", async () => {
    const jar = new Jar();
    await signIn(jar);

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    const location = new URL(res!.headers.get("location")!);

    expect(location.origin + location.pathname).toBe(`${ISSUER}/oauth2/logout`);
    expect(issuer.revokeCalls).toHaveLength(0);
  });
});

describe("the frontend API through the SDK's route (pontive-spec 52 §6.1)", () => {
  let upstream: { url: string; method: string; headers: Headers; body: string }[];

  const frontendFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith(`${ISSUER}/v1/frontend`)) return issuer.fetch(input, init);

    upstream.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body ? await new Response(init.body as BodyInit).text() : "",
    });
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "__Host-pontive_flow=f2; Path=/; Secure; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT");
    headers.append("set-cookie", "__Host-pontive_flow_hint=1; Path=/; Secure");
    return new Response(JSON.stringify({ ok: true }), { status: 201, headers });
  };

  beforeEach(() => {
    upstream = [];
    auth = makeAuth({ fetch: frontendFetch });
  });

  it("forwards a request under {basePath}/v1/frontend to the issuer, the app's own cookies left behind", async () => {
    const res = await auth.handle(
      new Request(`${ORIGIN}/api/auth/v1/frontend/authflows/signin/events?locale=de`, {
        method: "POST",
        headers: {
          cookie: "pontive_session=s0; pontive_session.1=s1; pontive_session_tx=t; __Host-pontive_flow=f1; other=1; other=2",
          "content-type": "application/json",
          origin: ORIGIN,
          "x-forwarded-for": "203.0.113.9",
        },
        body: JSON.stringify({ app_id: CLIENT_ID }),
      }),
    );

    expect(res!.status).toBe(201);
    expect(await res!.json()).toEqual({ ok: true });
    // Each cookie the auth server set comes back as it was set, Expires and all.
    expect(res!.headers.getSetCookie()).toEqual([
      "__Host-pontive_flow=f2; Path=/; Secure; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT",
      "__Host-pontive_flow_hint=1; Path=/; Secure",
    ]);

    expect(upstream).toHaveLength(1);
    const sent = upstream[0];
    expect(sent.url).toBe(`${ISSUER}/v1/frontend/authflows/signin/events?locale=de`);
    // Only a start is bound to an authorization request: this pushes nothing.
    expect(issuer.parCalls).toHaveLength(0);
    expect(sent.method).toBe("POST");
    expect(sent.body).toBe(JSON.stringify({ app_id: CLIENT_ID }));
    expect(sent.headers.get("cookie")).toBe("__Host-pontive_flow=f1; other=1; other=2");
    expect(sent.headers.get("origin")).toBe(ORIGIN);
    expect(sent.headers.get("x-forwarded-for")).toBe("203.0.113.9");
    expect(sent.headers.get("host")).toBeNull();
    // The app vouches for its user's address with its credentials (pontive-spec 52 §14.4).
    expect(sent.headers.get("x-pontive-client-ip")).toBe("203.0.113.9");
    expect(sent.headers.get("x-pontive-forwarder-authorization")).toBe(`Basic ${btoa(`${CLIENT_ID}:${SECRET}`)}`);
  });

  describe("the user's address, vouched for (pontive-spec 52 §14.4)", () => {
    const forward = async (headers: Record<string, string>) => {
      upstream = [];
      await auth.handle(new Request(`${ORIGIN}/api/auth/v1/frontend/authflows/signin/events`, { method: "POST", headers, body: "{}" }));
      expect(upstream).toHaveLength(1);

      return upstream[0].headers;
    };

    it("is the X-Forwarded-For entry proxyHops places from the end, never one the client wrote", async () => {
      // What the client sent, then what CloudFront and the load balancer appended.
      const chain = "198.51.100.66, 203.0.113.7, 130.176.1.2";

      expect((await forward({ "x-forwarded-for": chain })).get("x-pontive-client-ip")).toBe("130.176.1.2");

      auth = makeAuth({ fetch: frontendFetch, proxyHops: 2 });
      expect((await forward({ "x-forwarded-for": chain })).get("x-pontive-client-ip")).toBe("203.0.113.7");

      // Fewer entries than proxies: the furthest any of them saw.
      expect((await forward({ "x-forwarded-for": "203.0.113.7" })).get("x-pontive-client-ip")).toBe("203.0.113.7");
    });

    it("is X-Real-IP without a chain, and leaves the port a proxy wrote", async () => {
      expect((await forward({ "x-real-ip": "203.0.113.8" })).get("x-pontive-client-ip")).toBe("203.0.113.8");
      expect((await forward({ "x-forwarded-for": "203.0.113.9:51234" })).get("x-pontive-client-ip")).toBe("203.0.113.9");
      expect((await forward({ "x-forwarded-for": "[2001:db8::1]:443" })).get("x-pontive-client-ip")).toBe("2001:db8::1");
      expect((await forward({ "x-forwarded-for": "2001:db8::2" })).get("x-pontive-client-ip")).toBe("2001:db8::2");
    });

    it("replaces whatever the browser sent under the same names", async () => {
      const sent = await forward({
        "x-forwarded-for": "203.0.113.7",
        "x-pontive-client-ip": "192.0.2.1",
        "x-pontive-client-user-agent": "forged",
        "x-pontive-forwarder-authorization": "Basic Zm9yZ2VkOnNlY3JldA==",
      });

      expect(sent.get("x-pontive-client-ip")).toBe("203.0.113.7");
      expect(sent.get("x-pontive-client-user-agent")).toBeNull();
      expect(sent.get("x-pontive-forwarder-authorization")).toBe(`Basic ${btoa(`${CLIENT_ID}:${SECRET}`)}`);
    });

    it("sends neither header, the credentials included, when there is no address to vouch for", async () => {
      const cases: Record<string, string>[] = [{}, { "x-forwarded-for": "unknown" }, { "x-real-ip": "999.1.1.1" }, { "x-forwarded-for": "2001:db8::g" }, { "x-pontive-client-ip": "192.0.2.1" }];
      for (const headers of cases) {
        const sent = await forward(headers);

        expect(sent.get("x-pontive-client-ip"), JSON.stringify(headers)).toBeNull();
        expect(sent.get("x-pontive-forwarder-authorization"), JSON.stringify(headers)).toBeNull();
      }
    });

    it("form-encodes the credentials, as the token calls do", async () => {
      auth = makeAuth({ fetch: frontendFetch, clientSecret: "csk_a/b+c:d" });
      const sent = await forward({ "x-forwarded-for": "203.0.113.7" });

      expect(sent.get("x-pontive-forwarder-authorization")).toBe(`Basic ${btoa(`${CLIENT_ID}:csk_a%2Fb%2Bc%3Ad`)}`);
    });

    it("refuses a proxyHops that is not a whole number, 1 or more", () => {
      for (const proxyHops of [0, -1, 1.5, Number.NaN]) {
        expect(() => makeAuth({ proxyHops }), String(proxyHops)).toThrow(/proxyHops must be a whole number/);
      }
    });
  });

  it("sends no Cookie header when only the app's own cookies were sent", async () => {
    await auth.handle(new Request(`${ORIGIN}/api/auth/v1/frontend/instance`, { headers: { cookie: "pontive_session=s0; pontive_session_tx=t" } }));

    expect(upstream[0].url).toBe(`${ISSUER}/v1/frontend/instance`);
    expect(upstream[0].headers.has("cookie")).toBe(false);
  });

  it("carries nothing outside the frontend API", async () => {
    for (const path of [
      "/api/auth/v1/frontendx",
      "/api/auth/v1/me/sessions",
      "/api/auth/oauth2/token",
      "/api/auth/v1/frontend/../../oauth2/token",
      "/api/auth/v1/frontend/%2e%2e/%2e%2e/oauth2/token",
      "/v1/frontend/instance",
    ]) {
      expect(await auth.handle(new Request(`${ORIGIN}${path}`)), path).toBeNull();
    }
    expect(upstream).toHaveLength(0);
  });

  it("answers 502 when the issuer can't be reached", async () => {
    auth = makeAuth({
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(`${ISSUER}/v1/frontend`)) throw new TypeError("fetch failed");
        return issuer.fetch(input, init);
      },
    });

    const res = await auth.handle(new Request(`${ORIGIN}/api/auth/v1/frontend/instance`));

    expect(res!.status).toBe(502);
    expect(warnings.some((w) => w.includes("could not reach the auth server"))).toBe(true);
  });
});

describe("claims", () => {
  it("exposes the access token's claims, the claims template's among them", async () => {
    issuer.accessClaims = { legacy_user_id: "fb_9xK2", plan: { tier: "pro" } };
    const jar = new Jar();
    await signIn(jar);

    const session = await auth.getSession(jar.header());
    expect(session?.claims).toMatchObject({
      legacy_user_id: "fb_9xK2",
      plan: { tier: "pro" },
      sub: "user_1",
      iss: ISSUER,
    });
  });

  it("reads them from the current access token after a refresh", async () => {
    issuer.accessClaims = { legacy_user_id: "fb_9xK2" };
    issuer.accessTtl = 30; // inside the 60 s skew: due for refresh at once
    const jar = new Jar();
    await signIn(jar);
    expect((await auth.getSession(jar.header()))?.claims.generation).toBe(1);

    const outcome = await auth.refresh(request("/projects", jar));
    expect(outcome.session?.claims).toMatchObject({ legacy_user_id: "fb_9xK2", generation: 2 });
  });

  it("is empty for an access token that is not a JWT", async () => {
    const jar = new Jar();
    await signIn(jar);

    expect((await auth.getSession(jar.header()))?.claims).toEqual({});
  });
});

describe("organizations", () => {
  it("has no organization until one is chosen", async () => {
    const jar = new Jar();
    await signIn(jar);

    expect((await auth.getSession(jar.header()))?.organization).toBeNull();
  });

  it("passes the organization a sign-in should start in to the issuer", async () => {
    const start = await auth.handle(request("/api/auth/login?organization_id=org_a", new Jar()));
    const authorize = new URL(start!.headers.get("location")!);

    expect(authorize.searchParams.get("organization_id")).toBe("org_a");
  });

  // Where an accepted invitation lands: the app's login route, with the
  // organization joined and the address invited.
  it("passes login_hint on to the issuer", async () => {
    const start = await auth.handle(
      request("/api/auth/login?organization_id=org_a&login_hint=alice%40example.com", new Jar()),
    );
    const authorize = new URL(start!.headers.get("location")!);

    expect(authorize.searchParams.get("organization_id")).toBe("org_a");
    expect(authorize.searchParams.get("login_hint")).toBe("alice@example.com");
  });

  // Where an invitation's link lands when the app's initiate_login_uri is its
  // login route: the issuer carries the token to the sign-in page, whose flow
  // accepts the invitation (pontive-spec 06 D4).
  it("passes invite_token on to the issuer", async () => {
    const start = await auth.handle(request("/api/auth/login?invite_token=abc", new Jar()));
    const authorize = new URL(start!.headers.get("location")!);

    expect(authorize.searchParams.get("invite_token")).toBe("abc");
  });

  it("sends no invite_token when the login route has none", async () => {
    for (const path of ["/api/auth/login", "/api/auth/login?invite_token="]) {
      const start = await auth.handle(request(path, new Jar()));
      const authorize = new URL(start!.headers.get("location")!);

      expect(authorize.searchParams.has("invite_token")).toBe(false);
    }
  });

  it("switches with a refresh that names the organization, and returns", async () => {
    issuer.memberships = { org_a: ["admin", "viewer"] };
    const jar = new Jar();
    await signIn(jar);

    const res = await auth.handle(request("/api/auth/switch-organization?organization_id=org_a&returnTo=/projects", jar));
    jar.applyResponse(res!);

    expect(res!.status).toBe(302);
    expect(res!.headers.get("location")).toBe(`${ORIGIN}/projects`);
    expect(issuer.tokenCalls.at(-1)?.body.get("organization_id")).toBe("org_a");
    expect((await auth.getSession(jar.header()))?.organization).toEqual({
      id: "org_a",
      roles: ["admin", "viewer"],
      permissions: ["member:manage"],
    });
  });

  // A refused switch is not a sign-out: the session stays as it was and the app
  // is told why on its return path.
  it("keeps the session when the switch is refused", async () => {
    const jar = new Jar();
    await signIn(jar);
    const before = jar.header();

    const res = await auth.handle(request("/api/auth/switch-organization?organization_id=org_x&returnTo=/projects", jar));

    expect(res!.headers.get("location")).toBe(`${ORIGIN}/projects?organization_error=not_a_member`);
    expect(res!.headers.getSetCookie()).toEqual([]);
    expect((await auth.getSession(before))?.accessToken).toBe("at_1");
  });

  it("never returns to another origin after a switch", async () => {
    issuer.memberships = { org_a: ["admin"] };
    const jar = new Jar();
    await signIn(jar);

    const res = await auth.handle(request("/api/auth/switch-organization?organization_id=org_a&returnTo=//evil.example", jar));

    expect(new URL(res!.headers.get("location")!).origin).toBe(ORIGIN);
  });
});

// An app builder's preview is framed on the builder's site (pontive-spec 06,
// SDK in builder previews): the SDK's cookies are SameSite=None there, and a
// sign-in started in a popup hands back to the frame that opened it.
describe("in an app builder's preview", () => {
  const PREVIEW = "https://pr-42.myapp.lovableproject.com";

  async function signInAt(origin: string, path = "/api/auth/login?returnTo=/projects") {
    const jar = new Jar();
    const start = (await auth.handle(new Request(`${origin}${path}`, { headers: { cookie: jar.header() } })))!;
    const startCookies = start.headers.getSetCookie();
    jar.applyResponse(start);

    const authorize = new URL(start.headers.get("location")!);
    issuer.nonce = authorize.searchParams.get("nonce")!;
    const cb = (await auth.handle(
      new Request(`${origin}/api/auth/callback?code=c1&state=${authorize.searchParams.get("state")}`, {
        headers: { cookie: jar.header() },
      }),
    ))!;

    return { startCookies, cb, cbCookies: cb.headers.getSetCookie() };
  }

  it("writes the session and transaction cookies SameSite=None; Secure on a builder preview host", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });
    const { startCookies, cbCookies } = await signInAt(PREVIEW);

    expect(startCookies.length).toBeGreaterThan(0);
    for (const cookie of [...startCookies, ...cbCookies]) {
      expect(cookie).toContain("SameSite=None");
      expect(cookie).toContain("Secure");
      expect(cookie).not.toContain("Partitioned");
    }
  });

  it("keeps them Lax anywhere else, and as told by iframeSafe", async () => {
    const { startCookies, cbCookies } = await signInAt(ORIGIN);
    for (const cookie of [...startCookies, ...cbCookies]) expect(cookie).toContain("SameSite=Lax");

    auth = makeAuth({ baseUrl: PREVIEW, iframeSafe: false });
    for (const cookie of (await signInAt(PREVIEW)).startCookies) expect(cookie).toContain("SameSite=Lax");

    auth = makeAuth({ iframeSafe: true, secureCookies: false });
    for (const cookie of (await signInAt(ORIGIN)).startCookies) {
      expect(cookie).toContain("SameSite=None");
      expect(cookie).toContain("Secure");
    }
  });

  it("ends a popup sign-in by handing the return URL to the opener, on this origin only", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });
    const { cb, cbCookies } = await signInAt(PREVIEW, "/api/auth/login?returnTo=/projects&popup=1");

    expect(cb.status).toBe(200);
    expect(cb.headers.get("content-type")).toContain("text/html");
    expect(cb.headers.get("cache-control")).toBe("no-store");
    expect(cbCookies.some((c) => c.startsWith("pontive_session="))).toBe(true);

    const html = await cb.text();
    const data = JSON.parse(/<script type="application\/json" id="pontive-popup">(.*?)<\/script>/.exec(html)![1]);
    expect(data).toEqual({
      message: { type: "pontive:popup-complete", url: `${PREVIEW}/projects` },
      origin: PREVIEW,
    });
    expect(html).toContain("window.opener.postMessage(d.message,d.origin)");
  });

  it("hands a refused popup sign-in back too, and escapes what it embeds", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });
    const jar = new Jar();
    jar.applyResponse((await auth.handle(new Request(`${PREVIEW}/api/auth/login?popup=1`)))!);

    const cb = (await auth.handle(
      new Request(`${PREVIEW}/api/auth/callback?error=access_denied</script><script>alert(1)`, {
        headers: { cookie: jar.header() },
      }),
    ))!;

    const html = await cb.text();
    expect(html).not.toContain("</script><script>alert(1)");
    const data = JSON.parse(/<script type="application\/json" id="pontive-popup">(.*?)<\/script>/.exec(html)![1]);
    expect(new URL(data.message.url).origin).toBe(PREVIEW);
    expect(new URL(data.message.url).pathname).toBe("/api/auth/error");
  });
});

// A preview of a builder the app turned on (pontive-spec 06, Builder
// previews): the sign-in names the auth domain's hosted preview callback, runs
// in a popup, and the page that opened it forwards the response to the
// callback route, which redeems the code with that same redirect_uri.
describe("on a builder preview, through the hosted preview callback", () => {
  const PREVIEW = "https://3f2a9c1e.lovableproject.com";
  const HOSTED = `${ISSUER}/oauth2/preview-callback?origin=${encodeURIComponent(PREVIEW)}`;

  it("starts a sign-in not opened in a popup from a page that opens one", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });

    const res = (await auth.handle(new Request(`${PREVIEW}/api/auth/login?returnTo=/projects`)))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.getSetCookie()).toEqual([]);

    const csp = res.headers.get("content-security-policy")!;
    const nonce = /'nonce-([^']+)'/.exec(csp)![1];
    const html = await res.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(csp).not.toContain("unsafe-inline'; script");

    const data = JSON.parse(/<script type="application\/json" id="pontive-preview-signin">(.*?)<\/script>/.exec(html)![1]);
    expect(data).toEqual({
      popupUrl: `${PREVIEW}/api/auth/login?returnTo=%2Fprojects&popup=1`,
      authOrigin: ISSUER,
      callbackUrl: `${PREVIEW}/api/auth/callback`,
      type: "pontive:authorization-response",
    });
    expect(html).toContain("e.source!==w||e.origin!==d.authOrigin");
  });

  it("names the hosted callback as redirect_uri, and redeems the code with it", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });
    const jar = new Jar();

    const start = (await auth.handle(new Request(`${PREVIEW}/api/auth/login?popup=1&returnTo=/projects`)))!;
    expect(start.status).toBe(302);
    jar.applyResponse(start);

    const authorize = new URL(start.headers.get("location")!);
    expect(authorize.searchParams.get("redirect_uri")).toBe(HOSTED);
    issuer.nonce = authorize.searchParams.get("nonce")!;

    // The page that opened the popup forwards what the hosted callback handed it.
    const cb = (await auth.handle(
      new Request(`${PREVIEW}/api/auth/callback?code=c1&state=${authorize.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`, {
        headers: { cookie: jar.header() },
      }),
    ))!;

    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe(`${PREVIEW}/projects`);
    expect(cb.headers.getSetCookie().some((c) => c.startsWith("pontive_session="))).toBe(true);

    const exchange = issuer.tokenCalls.find((c) => c.body.get("grant_type") === "authorization_code")!;
    expect(exchange.body.get("redirect_uri")).toBe(HOSTED);
  });

  it("refuses a forwarded response that names another issuer", async () => {
    auth = makeAuth({ baseUrl: PREVIEW });
    const jar = new Jar();

    const start = (await auth.handle(new Request(`${PREVIEW}/api/auth/login?popup=1`)))!;
    jar.applyResponse(start);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");

    const cb = (await auth.handle(
      new Request(`${PREVIEW}/api/auth/callback?code=c1&state=${state}&iss=${encodeURIComponent("https://evil.example")}`, {
        headers: { cookie: jar.header() },
      }),
    ))!;

    expect(new URL(cb.headers.get("location")!).searchParams.get("error")).toBe("invalid_issuer");
    expect(issuer.tokenCalls.some((c) => c.body.get("grant_type") === "authorization_code")).toBe(false);
  });

  it("keeps the app's own callback when told never, and anywhere else", async () => {
    auth = makeAuth({ baseUrl: PREVIEW, previewCallback: "never" });
    let start = (await auth.handle(new Request(`${PREVIEW}/api/auth/login`)))!;
    expect(new URL(start.headers.get("location")!).searchParams.get("redirect_uri")).toBe(`${PREVIEW}/api/auth/callback`);

    auth = makeAuth({});
    start = (await auth.handle(new Request(`${ORIGIN}/api/auth/login`)))!;
    expect(new URL(start.headers.get("location")!).searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
  });
});

describe("the flow started with the page (pontive-spec 52 §14.3)", () => {
  /** A browser's load of a page: fetch metadata, its cookies, language, agent and address. */
  function pageLoad(path: string, jar = new Jar(), extra: Record<string, string> = {}) {
    return new Request(`${ORIGIN}${path}`, {
      headers: {
        cookie: jar.header(),
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "none",
        "user-agent": "Mozilla/5.0 Test",
        "accept-language": "de-DE,de;q=0.9",
        "x-forwarded-for": "203.0.113.7",
        ...extra,
      },
    });
  }

  function prepared(cookies: string[]) {
    const cookie = cookies.find((c) => c.startsWith("__Host-pontive_prepared_start="))!;
    const value = cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf(";"));
    // Deflated (zlib), base64url: as @pontive/oidc-client's takePreparedStart reads it.
    return { cookie, value: JSON.parse(inflateSync(Buffer.from(value, "base64url")).toString("utf8")) };
  }

  it("starts the sign-in page's flow as the widget would, and leaves its first screen for the widget", async () => {
    const jar = new Jar();
    jar.apply(["other=1"]);
    const cookies = await auth.prepareFlow(pageLoad("/login?redirect_url=%2Fprojects&login_hint=jane%40acme.test", jar));

    expect(issuer.parCalls).toHaveLength(1);
    expect(issuer.parCalls[0].body.get("login_hint")).toBe("jane@acme.test");
    expect(issuer.startCalls).toHaveLength(1);
    const sent = issuer.startCalls[0];
    expect(sent.url).toBe(`${ISSUER}/v1/frontend/authflows/signin/start`);
    expect(sent.body).toEqual({
      app_id: CLIENT_ID,
      origin_url: `${ORIGIN}/login?redirect_url=%2Fprojects&login_hint=jane%40acme.test`,
      signin_url: "/login",
      signup_url: "/signup",
      metadata: { redirect_url: "/projects", login_hint: "jane@acme.test" },
      auth_base_url: `${ORIGIN}/api/auth`,
      request_uri: "urn:ietf:params:oauth:request_uri:r1",
    });
    // From the user's browser, as the widget's own start is.
    expect(sent.headers.get("origin")).toBe(ORIGIN);
    expect(sent.headers.get("sec-fetch-site")).toBe("same-origin");
    expect(sent.headers.get("user-agent")).toBe("Mozilla/5.0 Test");
    expect(sent.headers.get("accept-language")).toBe("de-DE,de;q=0.9");
    expect(sent.headers.get("cookie")).toBe("other=1");

    // The flow's cookie, the sign-in's transaction, and the first screen.
    expect(cookies).toHaveLength(3);
    expect(cookies[0].startsWith("__Host-pontive_authflow_session_signin=f1;")).toBe(true);
    expect(cookies[1].startsWith("pontive_session_tx=")).toBe(true);
    const { cookie, value } = prepared(cookies);
    expect(cookie).not.toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("Max-Age=120");
    expect(value).toMatchObject({
      v: 1,
      intent: "signin",
      page: "/login?redirect_url=%2Fprojects&login_hint=jane%40acme.test",
      asked: {
        authorization_request: { return_to: "/projects", login_hint: "jane@acme.test" },
        signin_url: "/login",
        signup_url: "/signup",
      },
      response: { state: "signin-view" },
    });
    expect(Math.abs(value.at - Date.now())).toBeLessThan(5000);
  });

  it("is the flow the callback completes, returning to redirect_url", async () => {
    const jar = new Jar();
    jar.apply(await auth.prepareFlow(pageLoad("/login?redirect_url=%2Fprojects", jar)));
    const pushed = issuer.parCalls[0].body;
    issuer.nonce = pushed.get("nonce")!;

    const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${pushed.get("state")}&iss=${encodeURIComponent(ISSUER)}`, jar));

    expect(cb!.headers.get("location")).toBe(`${ORIGIN}/projects`);
  });

  it("starts the sign-up page's flow at signUpPath", async () => {
    auth = makeAuth({ signUpPath: "/register" });
    const cookies = await auth.prepareFlow(pageLoad("/register?locales=fr"));

    expect(issuer.startCalls[0].url).toBe(`${ISSUER}/v1/frontend/authflows/signup/start`);
    expect(issuer.startCalls[0].body).toMatchObject({ signup_url: "/register", locales: "fr" });
    expect(prepared(cookies).value).toMatchObject({ intent: "signup", asked: { locales: "fr", signup_url: "/register" } });
  });

  it("starts nothing for anything but a signed-out browser's load of the sign-in or sign-up page", async () => {
    const running = new Jar();
    running.apply(["__Host-pontive_authflow_session_signin=f0"]);
    const signedIn = new Jar();
    await signIn(signedIn);
    issuer.parCalls = [];

    const ignored: Request[] = [
      new Request(`${ORIGIN}/login`, { method: "POST", headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }),
      new Request(`${ORIGIN}/login`),
      pageLoad("/login", new Jar(), { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }),
      pageLoad("/login", new Jar(), { "sec-fetch-dest": "iframe" }),
      pageLoad("/login", new Jar(), { "sec-purpose": "prefetch;prerender" }),
      pageLoad("/login", new Jar(), { purpose: "prefetch" }),
      pageLoad("/projects"),
      pageLoad("/login/extra"),
      pageLoad("/login?resume=true"),
      pageLoad("/signup?continue=c1"),
      pageLoad("/login", running),
      pageLoad("/login", signedIn),
    ];
    for (const req of ignored) expect(await auth.prepareFlow(req), req.url).toEqual([]);

    expect(issuer.parCalls).toHaveLength(0);
    expect(issuer.startCalls).toHaveLength(0);
  });

  it("starts nothing on an app builder's preview", async () => {
    auth = makeAuth({ baseUrl: "https://abc.lovableproject.com" });
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);
    expect(issuer.parCalls).toHaveLength(0);
  });

  it("leaves the start to the widget when it fails, setting nothing", async () => {
    issuer.startRefusal = { status: 403, code: "origin_not_allowed", message: "the origin is not allowed" };
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);
    expect(warnings.some((w) => w.includes("403"))).toBe(true);

    issuer.startRefusal = undefined;
    issuer.parRefusal = { status: 400, error: "invalid_request", error_description: "redirect_uri is not registered" };
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);
  });

  it("leaves it to the widget after two seconds", async () => {
    issuer.hangStarts = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = auth.prepareFlow(pageLoad("/login"));
      await vi.advanceTimersByTimeAsync(2000);

      expect(await pending).toEqual([]);
      expect(warnings.some((w) => w.includes("2000 ms"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a start that is already the end, or moves on at once, to the widget", async () => {
    issuer.startAnswer = { state: "", auth_result: { status: "completed" } };
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);

    issuer.startAnswer = { state: "idp-redirect", redirection: { url: "https://idp.example/authorize" } };
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);
  });

  it("fits a real first screen, deflated", async () => {
    // As large as the dashboard's on dev (3.4 KB of JSON: 4.3 KB as base64url alone).
    const block = `<pont-field name="identifier" label="Email address" pont-id="e`;
    const render_spec = Array.from({ length: 30 }, (_, i) => `${block}${i}"></pont-field>`).join("\n");
    const messages = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`message_${i}`, "We couldn't reach the server. Check your connection."]));
    issuer.startAnswer = { state: "signin-view", render_spec, data: { messages } };
    expect(JSON.stringify(issuer.startAnswer).length).toBeGreaterThan(3000);

    const { cookie, value } = prepared(await auth.prepareFlow(pageLoad("/login")));

    expect(cookie.length).toBeLessThan(2500);
    expect(value.response).toEqual(issuer.startAnswer);
  });

  it("leaves a first screen too large for a cookie to the widget", async () => {
    // Random, so it does not deflate.
    issuer.startAnswer = { state: "signin-view", render_spec: randomBytes(4000).toString("base64") };
    expect(await auth.prepareFlow(pageLoad("/login"))).toEqual([]);
    expect(warnings.some((w) => w.includes("too large"))).toBe(true);
  });

  it("names the cookie without __Host- on a plain-http origin, where the browser would refuse it", async () => {
    auth = makeAuth({ baseUrl: "http://localhost:3000" });
    const cookies = await auth.prepareFlow(
      new Request("http://localhost:3000/login", { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }),
    );
    const cookie = cookies.find((c) => c.startsWith("pontive_prepared_start="));
    expect(cookie).toBeDefined();
    expect(cookie).not.toContain("Secure");
  });
});

describe("sign-ins pending at once in one browser (pontive-spec 52 §14.3)", () => {
  /** A hosted sign-in begun: its state and nonce, its transaction now in the jar. */
  async function begin(jar: Jar, returnTo: string) {
    const start = await auth.handle(request(`/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`, jar));
    jar.applyResponse(start!);
    const authorize = new URL(start!.headers.get("location")!);

    return { state: authorize.searchParams.get("state")!, nonce: authorize.searchParams.get("nonce")! };
  }

  async function complete(jar: Jar, begun: { state: string; nonce: string }) {
    issuer.nonce = begun.nonce;
    const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${begun.state}`, jar));
    jar.applyResponse(cb!);

    return cb!.headers.get("location");
  }

  it("completes an earlier sign-in after a later one began, and then the later one", async () => {
    const jar = new Jar();
    const first = await begin(jar, "/first");
    const second = await begin(jar, "/second");

    expect(await complete(jar, first)).toBe(`${ORIGIN}/first`);
    // Only the ended one is gone: the other is still pending.
    expect(jar.cookies.has("pontive_session_tx")).toBe(true);
    expect(await complete(jar, second)).toBe(`${ORIGIN}/second`);
    expect(jar.cookies.has("pontive_session_tx")).toBe(false);
  });

  it("uses each one once", async () => {
    const jar = new Jar();
    const begun = await begin(jar, "/once");

    expect(await complete(jar, begun)).toBe(`${ORIGIN}/once`);
    expect(await complete(jar, begun)).toBe(INVALID_STATE);
  });

  it("leaves the pending ones alone on a callback whose state is none of theirs", async () => {
    const jar = new Jar();
    const begun = await begin(jar, "/kept");

    const forged = await auth.handle(request("/api/auth/callback?code=c1&state=forged", jar));
    expect(forged!.headers.get("location")).toBe(INVALID_STATE);
    jar.applyResponse(forged!);

    expect(await complete(jar, begun)).toBe(`${ORIGIN}/kept`);
  });

  it("never completes a sign-in from a callback without a state, even with one pending", async () => {
    const jar = new Jar();
    const begun = await begin(jar, "/x");
    issuer.nonce = begun.nonce;

    const cb = await auth.handle(request("/api/auth/callback?code=c1", jar));

    // Refused, and the page's Try again goes back to where it began.
    expect(cb!.headers.get("location")).toBe(`${INVALID_STATE}&returnTo=%2Fx`);
  });

  it("keeps the four newest, the oldest going first", async () => {
    const jar = new Jar();
    const begun = [];
    for (let i = 0; i < 5; i++) begun.push(await begin(jar, `/p${i}`));

    expect(await complete(jar, begun[0])).toBe(INVALID_STATE);
    for (let i = 4; i >= 1; i--) expect(await complete(jar, begun[i])).toBe(`${ORIGIN}/p${i}`);
  });

  it("drops one older than the transaction's ten minutes", async () => {
    const jar = new Jar();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const old = await begin(jar, "/old");
      vi.setSystemTime(Date.now() + 9 * 60_000);
      const recent = await begin(jar, "/recent");
      vi.setSystemTime(Date.now() + 2 * 60_000);

      expect(await complete(jar, old)).toBe(INVALID_STATE);
      expect(await complete(jar, recent)).toBe(`${ORIGIN}/recent`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays under a cookie's size, dropping the oldest to keep the newest", async () => {
    const jar = new Jar();
    const long = `/${"a".repeat(900)}`;
    const begun = [];
    for (let i = 0; i < 4; i++) begun.push(await begin(jar, `${long}${i}`));

    expect(jar.cookies.get("pontive_session_tx")!.length).toBeLessThan(3800);
    expect(await complete(jar, begun[3])).toBe(`${ORIGIN}${long}3`);
    expect(await complete(jar, begun[0])).toBe(INVALID_STATE);
  });

  it("completes the sign-in on screen after a start was begun for another page beside it", async () => {
    // The sign-in page's flow, then a start for the sign-up page a switch went
    // to, which the user never took: the sign-in still completes.
    const jar = new Jar();
    const start = (path: string, asked: Record<string, unknown>) =>
      new Request(`${ORIGIN}/api/auth/v1/frontend/authflows/${path}/start`, {
        method: "POST",
        headers: { cookie: jar.header(), origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: JSON.stringify({ app_id: CLIENT_ID, authorization_request: asked }),
      });

    jar.applyResponse((await auth.handle(start("signin", { return_to: "/signed-in" })))!);
    const signin = issuer.parCalls[0].body;
    jar.applyResponse((await auth.handle(start("signup", { return_to: "/signed-up" })))!);

    issuer.nonce = signin.get("nonce")!;
    const cb = await auth.handle(request(`/api/auth/callback?code=c1&state=${signin.get("state")}`, jar));

    expect(cb!.headers.get("location")).toBe(`${ORIGIN}/signed-in`);
  });
});

// The signed-in widgets in server mode (pontive-spec 52 §15.3): the refresh
// token and each widget token in cookies of their own, the widget-token route,
// and the switch route's JSON answer.
describe("the signed-in widgets' tokens (pontive-spec 52 §15.3)", () => {
  const ME = "https://acme.auth.example/me/";
  const API = "https://api.us.example";

  function widgetToken(
    jar: Jar,
    audience: unknown,
    headers: Record<string, string> = {},
    organizationId?: unknown,
  ): Promise<Response | null> {
    return auth.handle(
      new Request(`${ORIGIN}/api/auth/widget-token`, {
        method: "POST",
        headers: {
          cookie: jar.header(),
          "content-type": "application/json",
          "sec-fetch-site": "same-origin",
          "x-pontive-sdk": "1",
          ...headers,
        },
        body: JSON.stringify({ audience, organization_id: organizationId }),
      }),
    );
  }

  /** The organization a widget token's answer acts in. */
  const orgOf = async (res: Response | null) => decodeJwt((await res!.json()).access_token).org_id;

  function switchJson(jar: Jar, organizationId: string, headers: Record<string, string> = {}): Promise<Response | null> {
    return auth.handle(
      new Request(`${ORIGIN}/api/auth/switch-organization?organization_id=${organizationId}`, {
        method: "POST",
        headers: { cookie: jar.header(), accept: "application/json", "sec-fetch-site": "same-origin", ...headers },
      }),
    );
  }

  const draws = () => issuer.tokenCalls.filter((c) => c.body.get("resource"));
  const names = (res: Response) => res.headers.getSetCookie().map((c) => c.slice(0, c.indexOf("=")));

  it("keeps the refresh token in a cookie of its own, never in the session cookie", async () => {
    const jar = new Jar();
    await signIn(jar);

    const session = await unseal<Record<string, unknown>>(jar.cookies.get("pontive_session")!, SESSION_SECRET);
    expect(session).not.toBeNull();
    expect(session).not.toHaveProperty("refreshToken");
    expect(await unseal(jar.cookies.get("pontive_session_rt")!, SESSION_SECRET)).toMatchObject({ refreshToken: "rt_1", sessionId: "sess_1" });
  });

  it("does not read another session's refresh token: a session without its own is signed out at its refresh", async () => {
    issuer.accessTtl = 30;
    const mine = new Jar();
    await signIn(mine);
    issuer.sid = "sess_2";
    const theirs = new Jar();
    await signIn(theirs);

    mine.cookies.set("pontive_session_rt", theirs.cookies.get("pontive_session_rt")!);
    const out = await auth.refresh(request("/projects", mine));

    expect(out.session).toBeNull();
    expect(issuer.refreshCalls).toBe(0);
  });

  it("draws a me token with the refresh token, writing the rotated refresh token and its own cookie, never the session cookie", async () => {
    const jar = new Jar();
    await signIn(jar);
    const session = jar.cookies.get("pontive_session");

    const res = await widgetToken(jar, "me");
    jar.applyResponse(res!);

    expect(res!.status).toBe(200);
    expect(res!.headers.get("cache-control")).toBe("no-store");
    const answer = await res!.json();
    expect(answer).toMatchObject({ access_token: "wt_2", scopes: ["pontive:me:read", "pontive:me:manage"] });
    // Counted down from the token's expiry, rounded down.
    expect(answer.expires_in).toBeGreaterThanOrEqual(598);
    expect(answer.expires_in).toBeLessThanOrEqual(600);
    expect(draws()).toHaveLength(1);
    expect(draws()[0].body.get("resource")).toBe(ME);
    expect(draws()[0].body.get("refresh_token")).toBe("rt_1");
    expect(draws()[0].authorization).toMatch(/^Basic /);

    expect(names(res!).sort()).toEqual(["pontive_session_rt", "pontive_session_wt_me"]);
    expect(res!.headers.getSetCookie().find((c) => c.startsWith("pontive_session_wt_me="))).toContain("Path=/api/auth;");
    expect(jar.cookies.get("pontive_session")).toBe(session);
    // The app's own access token is as it was.
    expect((await auth.getSession(jar.header()))?.accessToken).toBe("at_1");
    // The next refresh spends the rotated refresh token.
    expect(await unseal(jar.cookies.get("pontive_session_rt")!, SESSION_SECRET)).toMatchObject({ refreshToken: "rt_2", sessionId: "sess_1" });
  });

  it("hands back a held token while it has more than a minute left, drawing nothing", async () => {
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);

    const again = await widgetToken(jar, "me");

    expect(again!.status).toBe(200);
    expect((await again!.json()).access_token).toBe("wt_2");
    expect(again!.headers.getSetCookie()).toEqual([]);
    expect(draws()).toHaveLength(1);
  });

  it("draws once for concurrent requests of one audience", async () => {
    const jar = new Jar();
    await signIn(jar);

    const answers = await Promise.all(Array.from({ length: 4 }, () => widgetToken(jar, "me")));

    expect(draws()).toHaveLength(1);
    for (const res of answers) expect((await res!.json()).access_token).toBe("wt_2");
  });

  it("draws a management token for the runtime config's management API, by its origin", async () => {
    issuer.runtimeConfig = { api_base_url: `${API}/v1` };
    const jar = new Jar();
    await signIn(jar);

    const res = await widgetToken(jar, "management");

    expect(res!.status).toBe(200);
    expect(draws()[0].body.get("resource")).toBe(API);
    expect(names(res!)).toContain("pontive_session_wt_mgmt");
  });

  it("answers 503 for a management token while the management API is not known, drawing nothing", async () => {
    const jar = new Jar();
    await signIn(jar);

    const res = await widgetToken(jar, "management");

    expect(res!.status).toBe(503);
    expect(draws()).toHaveLength(0);
  });

  it("takes no audience but its two names", async () => {
    const jar = new Jar();
    await signIn(jar);

    for (const audience of ["https://evil.example", "", null, { audience: "me" }]) {
      expect((await widgetToken(jar, audience))!.status).toBe(400);
    }
    expect(draws()).toHaveLength(0);
  });

  it("refuses a page on another site, or a request without the SDK's header, drawing nothing", async () => {
    const jar = new Jar();
    await signIn(jar);

    expect((await widgetToken(jar, "me", { "sec-fetch-site": "cross-site" }))!.status).toBe(403);
    expect((await widgetToken(jar, "me", { "sec-fetch-site": "same-site" }))!.status).toBe(403);
    const withoutHeader = new Request(`${ORIGIN}/api/auth/widget-token`, {
      method: "POST",
      headers: { cookie: jar.header(), "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ audience: "me" }),
    });
    expect((await auth.handle(withoutHeader))!.status).toBe(403);
    expect(draws()).toHaveLength(0);
  });

  it("answers 401 and clears every cookie without a session", async () => {
    const jar = new Jar();
    const res = await widgetToken(jar, "me");

    expect(res!.status).toBe(401);
    expect(await res!.json()).toEqual({ error: "not_signed_in" });
    expect(names(res!)).toEqual(expect.arrayContaining(["pontive_session_rt", "pontive_session_wt_me", "pontive_session_wt_mgmt"]));
  });

  it("signs out when the issuer refuses the refresh token, clearing every cookie", async () => {
    const jar = new Jar();
    await signIn(jar);
    issuer.refreshStatus = 400;

    const res = await widgetToken(jar, "me");
    jar.applyResponse(res!);

    expect(res!.status).toBe(401);
    expect(jar.cookies.has("pontive_session")).toBe(false);
    expect(jar.cookies.has("pontive_session_rt")).toBe(false);
  });

  it("passes a refusal of the scope or the audience on with its code, and keeps the session", async () => {
    const jar = new Jar();
    await signIn(jar);
    issuer.widgetRefusal = { status: 400, error: "invalid_scope" };

    const res = await widgetToken(jar, "me");
    jar.applyResponse(res!);

    expect(res!.status).toBe(400);
    expect((await res!.json()).error).toBe("invalid_scope");
    expect(jar.cookies.has("pontive_session")).toBe(true);
    expect(jar.cookies.has("pontive_session_rt")).toBe(true);
  });

  it("switches for a page asking for JSON, answering the organization, and drops the tokens drawn before", async () => {
    issuer.memberships = { org_a: ["admin"] };
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);
    expect(jar.cookies.has("pontive_session_wt_me")).toBe(true);

    const res = await switchJson(jar, "org_a");
    jar.applyResponse(res!);

    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({ organization: { id: "org_a", roles: ["admin"], permissions: ["member:manage"] } });
    expect(jar.cookies.has("pontive_session_wt_me")).toBe(false);
    // The switch spent the refresh token the draw rotated.
    expect(issuer.tokenCalls.at(-1)?.body.get("refresh_token")).toBe("rt_2");

    // A token drawn now is the new organization's.
    jar.applyResponse((await widgetToken(jar, "me"))!);
    expect(draws()).toHaveLength(2);
  });

  it("does not hand back a token drawn in another organization", async () => {
    issuer.memberships = { org_a: ["admin"] };
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);
    const held = jar.cookies.get("pontive_session_wt_me")!;

    jar.applyResponse((await switchJson(jar, "org_a"))!);
    jar.cookies.set("pontive_session_wt_me", held); // a cookie the browser had not yet dropped

    const res = await widgetToken(jar, "me");
    expect((await res!.json()).access_token).not.toBe("wt_2");
    expect(draws()).toHaveLength(2);
  });

  // A token for a named organization (pontive-spec 66, P1 and P2): what lets
  // each browser tab act in its own.
  describe("for a named organization", () => {
    const named = (jar: Jar, organizationId: unknown) => widgetToken(jar, "me", {}, organizationId);

    beforeEach(() => {
      issuer.memberships = { org_a: ["admin"], org_b: ["member"] };
    });

    it("names it to the issuer and leaves the session where it is", async () => {
      const jar = new Jar();
      await signIn(jar);
      jar.applyResponse((await switchJson(jar, "org_a"))!);
      const session = jar.cookies.get("pontive_session");

      const res = await named(jar, "org_b");
      jar.applyResponse(res!);

      expect(res!.status).toBe(200);
      expect(await orgOf(res)).toBe("org_b");
      expect(draws()[0].body.get("token_organization_id")).toBe("org_b");
      expect(draws()[0].body.get("organization_id")).toBeNull();
      expect(draws()[0].body.get("resource")).toBe(ME);
      expect(jar.cookies.get("pontive_session")).toBe(session);
      expect((await auth.getSession(jar.header()))?.organization?.id).toBe("org_a");
      expect(await unseal(jar.cookies.get("pontive_session_rt")!, SESSION_SECRET)).toMatchObject({ refreshToken: "rt_3" });
    });

    it("hands a held token back for its own organization only", async () => {
      const jar = new Jar();
      await signIn(jar);
      jar.applyResponse((await named(jar, "org_b"))!);

      expect(await orgOf(await named(jar, "org_b"))).toBe("org_b");
      expect(draws()).toHaveLength(1);

      expect(await orgOf(await named(jar, "org_a"))).toBe("org_a");
      // The session's own, which is in no organization.
      expect((await (await widgetToken(jar, "me"))!.json()).access_token).toMatch(/^wt_/);
      expect(draws()).toHaveLength(3);
    });

    it("gives tabs asking at the same time each their own", async () => {
      const jar = new Jar();
      await signIn(jar);

      const tabs = ["org_a", "org_b", "org_a", "org_b"];
      const answers = await Promise.all(tabs.map((id) => named(jar, id)));

      expect(await Promise.all(answers.map(orgOf))).toEqual(tabs);
      expect(draws()).toHaveLength(2);
    });

    it("answers 403 not_a_member where the user cannot act, writing no cookie", async () => {
      const jar = new Jar();
      await signIn(jar);

      const res = await named(jar, "org_x");

      expect(res!.status).toBe(403);
      expect((await res!.json()).error).toBe("not_a_member");
      expect(res!.headers.getSetCookie()).toEqual([]);
    });

    it("never hands over a token for another organization, keeping the rotated refresh token", async () => {
      issuer.knowsTokenOrganization = false;
      const jar = new Jar();
      await signIn(jar);

      const res = await named(jar, "org_b");

      expect(res!.status).toBe(502);
      expect(await res!.json()).not.toHaveProperty("access_token");
      expect(names(res!)).toEqual(["pontive_session_rt"]);
    });

    it("refuses anything but an id, drawing nothing", async () => {
      const jar = new Jar();
      await signIn(jar);

      for (const id of ["", 7, { id: "org_a" }]) expect((await named(jar, id))!.status).toBe(400);
      expect(draws()).toHaveLength(0);
    });
  });

  it("answers a refused switch asked for JSON with its code, leaving the session", async () => {
    const jar = new Jar();
    await signIn(jar);

    const res = await switchJson(jar, "org_x");

    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ error: "not_a_member" });
    expect(res!.headers.getSetCookie()).toEqual([]);
  });

  it("refuses a switch asked for JSON from another site", async () => {
    issuer.memberships = { org_a: ["admin"] };
    const jar = new Jar();
    await signIn(jar);

    const res = await switchJson(jar, "org_a", { "sec-fetch-site": "cross-site" });

    expect(res!.status).toBe(403);
    expect(issuer.tokenCalls.some((c) => c.body.get("organization_id"))).toBe(false);
  });

  it("clears the refresh token's and the widget tokens' cookies at logout", async () => {
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);

    const res = await auth.handle(request("/api/auth/logout", jar, "POST"));
    jar.applyResponse(res!);

    expect([...jar.cookies.keys()].filter((n) => n.startsWith("pontive_session"))).toEqual([]);
  });

  it("clears them all when the middleware's refresh signs the user out", async () => {
    issuer.accessTtl = 30;
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);
    issuer.refreshStatus = 400;

    const out = await auth.refresh(request("/projects", jar));
    jar.apply(out.setCookies);

    expect([...jar.cookies.keys()].filter((n) => n.startsWith("pontive_session"))).toEqual([]);
  });

  it("never forwards the refresh token's or the widget tokens' cookies to the issuer", async () => {
    let forwarded: string | null | undefined;
    auth = makeAuth({
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.startsWith(`${ISSUER}/v1/frontend/sessions`)) return issuer.fetch(input, init);
        forwarded = new Headers(init?.headers).get("cookie");
        return Response.json({});
      },
    });
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await widgetToken(jar, "me"))!);
    jar.cookies.set("other", "1");
    expect(jar.cookies.has("pontive_session_rt") && jar.cookies.has("pontive_session_wt_me")).toBe(true);

    await auth.handle(request("/api/auth/v1/frontend/sessions", jar));

    expect(forwarded).toBe("other=1");
  });

  it("gives the provider the session, the auth domain and the management API in server mode", async () => {
    issuer.runtimeConfig = { api_base_url: API, authz_base_url: "https://authz.us.example" };
    issuer.memberships = { org_a: ["admin"] };
    const jar = new Jar();
    await signIn(jar);
    jar.applyResponse((await switchJson(jar, "org_a"))!);

    const props = await auth.providerProps(jar.header());

    expect(props).toMatchObject({
      mode: "server",
      domain: "/api/auth",
      issuer: ISSUER,
      apiBaseUrl: API,
      authzBaseUrl: "https://authz.us.example",
      scope: "openid email profile pontive:me:read pontive:me:manage",
      session: {
        user: { sub: "user_1", email: "jane@acme.test", name: "Jane" },
        organization: { id: "org_a", roles: ["admin"], permissions: ["member:manage"] },
      },
    });
    expect(JSON.stringify(props)).not.toMatch(/rt_|at_|wt_/);
    expect((await auth.providerProps("")).session).toBeNull();
    expect(await auth.providerProps()).not.toHaveProperty("session");
  });
});
