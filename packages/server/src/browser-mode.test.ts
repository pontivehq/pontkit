import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ACCESS_COOKIE, SESSION_HINT_COOKIE } from "./browser-mode";
import { resetOidcCaches } from "./oidc";
import { createServerAuth } from "./auth";
import type { ServerAuth } from "./server-auth";

// Browser mode: no client secret. The browser SDK owns the session and is the
// only refresher; the server reads the access token cookie and sends a lapsed
// navigation through the handshake.

const ISSUER = "https://acme.auth.example";
const ORIGIN = "https://app.example";
const CLIENT_ID = "app_1";

let privateKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
});

let tokenCalls: number;
let userinfoCalls: number;
let userinfoStatus: number;
let userinfoSub: string;
let warnings: string[];
let auth: ServerAuth;

const fakeFetch: typeof fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  if (url === `${ISSUER}/.well-known/openid-configuration`) {
    return Response.json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      jwks_uri: `${ISSUER}/jwks.json`,
      userinfo_endpoint: `${ISSUER}/oauth2/userinfo`,
    });
  }
  if (url === `${ISSUER}/oauth2/userinfo`) {
    userinfoCalls++;
    if (userinfoStatus !== 200) return new Response("nope", { status: userinfoStatus });
    return Response.json({ sub: userinfoSub, email: "jane@acme.test", name: "Jane Doe", email_verified: true });
  }
  if (url === `${ISSUER}/jwks.json`) return Response.json({ keys: [publicJwk] });
  if (url === `${ISSUER}/oauth2/token`) tokenCalls++;

  return new Response("not found", { status: 404 });
};

function accessToken(
  opts: { exp?: string | number; aud?: string; iss?: string; claims?: Record<string, unknown> } = {},
): Promise<string> {
  // As Pontive issues them: who (sub) and what (scope, sid), no profile.
  return new SignJWT({ sid: "sess_1", scope: "openid", jti: Math.random().toString(36), ...opts.claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? CLIENT_ID)
    .setSubject("user_1")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(privateKey);
}

function request(path: string, cookies: Record<string, string>): Request {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  return new Request(`${ORIGIN}${path}`, { headers: { cookie } });
}

beforeEach(() => {
  resetOidcCaches();
  tokenCalls = 0;
  userinfoCalls = 0;
  userinfoStatus = 200;
  userinfoSub = "user_1";
  warnings = [];
  auth = createServerAuth({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    fetch: fakeFetch,
    logger: { warn: (...args: unknown[]) => void warnings.push(args.join(" ")) },
  });
});

describe("browser mode", () => {
  it("needs no session secret and serves no routes but switching organization", async () => {
    expect(await auth.handle(new Request(`${ORIGIN}/api/auth/login`))).toBeNull();
  });

  it("reads the user and token from a valid access cookie, without refreshing", async () => {
    const token = await accessToken();
    const out = await auth.refresh(request("/projects", { [ACCESS_COOKIE]: token, [SESSION_HINT_COOKIE]: "1" }));

    expect(out.session?.user).toMatchObject({ id: "user_1", email: "jane@acme.test", name: "Jane Doe", emailVerified: true });
    expect(out.session?.accessToken).toBe(token);
    expect(out.session?.sessionId).toBe("sess_1");
    expect(out.handshake).toBeUndefined();
    expect(out.setCookies).toEqual([]);
    expect(tokenCalls).toBe(0);

    expect((await auth.getSession(`${ACCESS_COOKIE}=${token}`))?.user.id).toBe("user_1");
  });

  it("sends a signed-in browser with a lapsed token through the handshake, never refreshing itself", async () => {
    const expired = await accessToken({ exp: Math.floor(Date.now() / 1000) - 10 });
    const out = await auth.refresh(request("/projects?tab=1", { [ACCESS_COOKIE]: expired, [SESSION_HINT_COOKIE]: "1" }));

    expect(out.session).toBeNull();
    const handshake = new URL(out.handshake!, ORIGIN);
    expect(handshake.pathname).toBe("/__pontive/oauth2/session");
    expect(handshake.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(handshake.searchParams.get("return_to")).toBe("/projects?tab=1");
    expect(tokenCalls).toBe(0);
    // Expiry is the ordinary case, not worth a warning.
    expect(warnings).toEqual([]);
  });

  it("does the same when the access cookie is gone but the marker is not", async () => {
    const out = await auth.refresh(request("/projects", { [SESSION_HINT_COOKIE]: "1" }));
    expect(out.handshake).toContain("/__pontive/oauth2/session");
  });

  it("leaves a signed-out browser alone: no marker, no handshake", async () => {
    const out = await auth.refresh(request("/projects", {}));
    expect(out.session).toBeNull();
    expect(out.handshake).toBeUndefined();
  });

  it("reads the profile once per token, not once per request", async () => {
    const token = await accessToken();
    for (let i = 0; i < 3; i++) await auth.getSession(`${ACCESS_COOKIE}=${token}`);
    expect(userinfoCalls).toBe(1);

    // A new token (after a refresh) is a new lookup.
    await auth.getSession(`${ACCESS_COOKIE}=${await accessToken()}`);
    expect(userinfoCalls).toBe(2);
  });

  it("keeps the session when the profile cannot be read, and tries again next time", async () => {
    userinfoStatus = 503;
    const token = await accessToken();

    const session = await auth.getSession(`${ACCESS_COOKIE}=${token}`);
    expect(session?.user.id).toBe("user_1");
    expect(session?.user.email).toBeUndefined();
    expect(warnings.some((w) => w.includes("profile"))).toBe(true);

    userinfoStatus = 200;
    expect((await auth.getSession(`${ACCESS_COOKIE}=${token}`))?.user.email).toBe("jane@acme.test");
  });

  it("names the user the token names, whatever the profile says", async () => {
    userinfoSub = "user_someone_else";
    const session = await auth.getSession(`${ACCESS_COOKIE}=${await accessToken()}`);
    expect(session?.user.id).toBe("user_1");
  });

  it("refuses a token for another app or another issuer, and says so", async () => {
    for (const token of [await accessToken({ aud: "app_other" }), await accessToken({ iss: "https://evil.example" })]) {
      expect(await auth.getSession(`${ACCESS_COOKIE}=${token}`)).toBeNull();
    }
    expect(warnings).toHaveLength(2);
  });

  it("accepts a token for the API the app signs in for, and still no other", async () => {
    auth = createServerAuth({ issuer: ISSUER, clientId: CLIENT_ID, fetch: fakeFetch, api: { resource: "api://acme", scopes: ["read"] } });
    const forApi = await accessToken({ aud: "api://acme" });

    expect((await auth.getSession(`${ACCESS_COOKIE}=${forApi}`))?.accessToken).toBe(forApi);
    expect(await auth.getSession(`${ACCESS_COOKIE}=${await accessToken({ aud: "api://other" })}`)).toBeNull();
  });

  it("refuses a tampered token", async () => {
    const token = await accessToken();
    const [h, p, s] = token.split(".");
    const tampered = [h, p.slice(0, -2) + (p.endsWith("A") ? "BB" : "AA"), s].join(".");

    expect(await auth.getSession(`${ACCESS_COOKIE}=${tampered}`)).toBeNull();
  });

  it("honours a custom auth proxy path", async () => {
    auth = createServerAuth({ issuer: ISSUER, clientId: CLIENT_ID, fetch: fakeFetch, authPath: "/auth-proxy/" });
    const out = await auth.refresh(request("/", { [SESSION_HINT_COOKIE]: "1" }));
    expect(out.handshake?.startsWith("/auth-proxy/oauth2/session?")).toBe(true);
  });
});

describe("mode selection", () => {
  it("requires a session secret only with a client secret", () => {
    expect(() => createServerAuth({ issuer: ISSUER, clientId: CLIENT_ID })).not.toThrow();
    expect(() => createServerAuth({ issuer: ISSUER, clientId: CLIENT_ID, clientSecret: "cs" })).toThrow(/sessionSecret/);
  });
});

describe("browser mode organizations", () => {
  it("reads the organization from the access token", async () => {
    const token = await accessToken({ claims: { org_id: "org_a", roles: ["admin"], permissions: ["member:manage"] } });

    const session = await auth.getSession(`${ACCESS_COOKIE}=${token}`);

    expect(session?.organization).toEqual({ id: "org_a", roles: ["admin"], permissions: ["member:manage"] });
  });

  it("exposes the access token's claims, the claims template's among them", async () => {
    const token = await accessToken({ claims: { legacy_user_id: "fb_9xK2" } });

    const session = await auth.getSession(`${ACCESS_COOKIE}=${token}`);

    expect(session?.claims).toMatchObject({ legacy_user_id: "fb_9xK2", sub: "user_1", sid: "sess_1", iss: ISSUER });
    // The profile fills the user, never the claims: they are the token's alone.
    expect(session?.claims).not.toHaveProperty("email");
  });

  it("has no organization when the token names none", async () => {
    expect((await auth.getSession(`${ACCESS_COOKIE}=${await accessToken()}`))?.organization).toBeNull();
  });

  // The server never spends the refresh token in this mode: a switch sends the
  // browser through the auth server's handshake with the organization.
  it("switches by sending the browser through the handshake", async () => {
    const res = await auth.handle(
      new Request(`${ORIGIN}/api/auth/switch-organization?organization_id=org_b&returnTo=/projects?tab=1`),
    );

    expect(res?.status).toBe(302);
    // A path, not an absolute URL: request.url behind a proxy is the server's
    // own address, which the browser cannot reach.
    const location = res!.headers.get("location")!;
    expect(location.startsWith("/__pontive/oauth2/session?")).toBe(true);
    const handshake = new URL(location, ORIGIN);
    expect(handshake.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(handshake.searchParams.get("organization_id")).toBe("org_b");
    expect(handshake.searchParams.get("return_to")).toBe("/projects?tab=1");
    expect(tokenCalls).toBe(0);
  });

  it("never returns to another origin after a switch", async () => {
    const res = await auth.handle(new Request(`${ORIGIN}/api/auth/switch-organization?organization_id=org_b&returnTo=//evil.example`));

    expect(new URL(res!.headers.get("location")!, ORIGIN).searchParams.get("return_to")).toBe("/");
  });

  it("redirects to a path even when the request arrives on the server's internal address", async () => {
    const res = await auth.handle(new Request("https://0.0.0.0:3000/api/auth/switch-organization?organization_id=org_b&returnTo=/server"));

    expect(res!.headers.get("location")).toMatch(/^\/__pontive\/oauth2\/session\?/);
  });
});
