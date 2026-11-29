import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetOidcCaches } from "./oidc";
import { BearerError, createResourceServer, type ResourceServerConfig } from "./resource-server";
import { requireBearer as expressRequireBearer, wellKnown, type NodeResponseLike } from "./resource-server-express";
import { bearerAuthOptions, principalOf, tokenVerifier } from "./resource-server-mcp";

const ISSUER_A = "https://acme.auth.us.pontive.app";
const ISSUER_B = "https://login.acme.com";
const RESOURCE = "https://mcp.acme.com/mcp";
const METADATA_URL = "https://mcp.acme.com/.well-known/oauth-protected-resource/mcp";
const MGMT = "https://api.us.pontive.com";

type Key = { privateKey: CryptoKey; jwk: JWK };
const keys: Record<string, Key> = {};

beforeAll(async () => {
  for (const [issuer, kid] of [
    [ISSUER_A, "a1"],
    [ISSUER_B, "b1"],
    ["https://evil.example", "e1"],
  ] as const) {
    const pair = await generateKeyPair("RS256");
    keys[issuer] = {
      privateKey: pair.privateKey,
      jwk: { ...(await exportJWK(pair.publicKey)), kid, alg: "RS256", use: "sig" },
    };
  }
});

/** Discovery, JWKS and AS metadata for each issuer, and the management API; everything it is asked is recorded. */
class FakeNetwork {
  calls: string[] = [];
  asMetadataStatus = 200;
  metadataDoc: Record<string, unknown> = {
    resource: RESOURCE,
    authorization_servers: [ISSUER_A],
    scopes_supported: ["files:read", "files:write", "files:admin"],
    bearer_methods_supported: ["header"],
    resource_name: "Acme Files (dashboard)",
  };
  tokenRequests: URLSearchParams[] = [];
  metadataAuth: (string | null)[] = [];

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    this.calls.push(url);

    for (const issuer of [ISSUER_A, ISSUER_B, "https://evil.example"]) {
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth2/authorize`,
          token_endpoint: `${issuer}/oauth2/token`,
          jwks_uri: `${issuer}/oauth2/jwks`,
        });
      }
      if (url === `${issuer}/oauth2/jwks`) return Response.json({ keys: [keys[issuer]!.jwk] });
      if (url === `${issuer}/.well-known/oauth-authorization-server`) {
        if (this.asMetadataStatus !== 200) return new Response("nope", { status: this.asMetadataStatus });
        return Response.json({ issuer, token_endpoint: `${issuer}/oauth2/token`, from: "rfc8414" });
      }
      if (url === `${issuer}/oauth2/token`) {
        this.tokenRequests.push(new URLSearchParams(init?.body as URLSearchParams));
        return Response.json({ access_token: "mgmt-token", token_type: "Bearer", expires_in: 600 });
      }
    }

    if (url === `${MGMT}/mgmt/v1/apis/api_1/resource-metadata`) {
      this.metadataAuth.push(new Headers(init?.headers).get("authorization"));
      return Response.json(this.metadataDoc);
    }

    return new Response("not found", { status: 404 });
  };
}

let net: FakeNetwork;
let warn: ReturnType<typeof vi.fn<(message: string) => void>>;

beforeEach(() => {
  resetOidcCaches();
  net = new FakeNetwork();
  warn = vi.fn<(message: string) => void>();
});

const nowS = () => Math.floor(Date.now() / 1000);

async function token(
  claims: JWTPayload = {},
  opts: { issuer?: string; typ?: string; signWith?: string; kid?: string } = {},
): Promise<string> {
  const issuer = opts.issuer ?? ISSUER_A;
  const key = keys[opts.signWith ?? issuer]!;
  return new SignJWT({
    sub: "usr_1",
    aud: RESOURCE,
    client_id: "app_1",
    scope: "openid files:read",
    roles: ["admin"],
    permissions: ["files:read"],
    org_id: "org_1",
    exp: nowS() + 600,
    iat: nowS(),
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? key.jwk.kid!, typ: opts.typ ?? "at+jwt" })
    .setIssuer(issuer)
    .sign(key.privateKey);
}

function server(overrides: Partial<ResourceServerConfig> = {}) {
  return createResourceServer({
    issuer: [ISSUER_A, ISSUER_B],
    resource: RESOURCE,
    scopes: ["files:read", "files:write"],
    resourceName: "Acme Files",
    fetch: net.fetch,
    logger: { warn },
    ...overrides,
  });
}

const bearer = (t: string) => new Request(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${t}` } });

async function refusal(promise: Promise<unknown>): Promise<BearerError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof BearerError) return err;
    throw err;
  }
  throw new Error("expected a BearerError");
}

describe("verify", () => {
  it("accepts a valid access token and builds the principal", async () => {
    const rs = server();
    const t = await token();
    const p = await rs.verify(bearer(t));

    expect(p).toEqual({
      sub: "usr_1",
      kind: "user",
      clientId: "app_1",
      orgId: "org_1",
      roles: ["admin"],
      permissions: ["files:read"],
      scopes: ["openid", "files:read"],
      isDelegated: false,
      token: t,
    });
  });

  it("tells the kind from the sub's prefix and reads agent_instance and act", async () => {
    const rs = server();
    const svc = await rs.verifyToken(await token({ sub: "svc_1", org_id: undefined }));
    expect(svc.kind).toBe("service_account");
    expect(svc.orgId).toBeUndefined();

    const agent = await rs.verifyToken(await token({ sub: "agt_1", agent_instance: "run-42" }));
    expect(agent).toMatchObject({ kind: "agent", agentInstance: "run-42" });

    const delegated = await rs.verifyToken(
      await token({ sub: "usr_1", agent_instance: "ignored", act: { sub: "agt_9", agent_instance: "run-7" } }),
    );
    expect(delegated.agentInstance).toBeUndefined();
    expect(delegated.actor).toEqual({ sub: "agt_9", kind: "agent", agentInstance: "run-7" });
  });

  it("marks an agent's token for a user as delegated: the subject stays the user", async () => {
    const p = await server().verifyToken(await token({ sub: "usr_1", act: { sub: "agt_9", agent_instance: "run-7" } }));
    expect(p.isDelegated).toBe(true);
    expect(p.kind).toBe("user");
    expect(p.sub).toBe("usr_1");
    if (!p.isDelegated) throw new Error("narrowing");
    expect(p.actor).toEqual({ sub: "agt_9", kind: "agent", agentInstance: "run-7" });
  });

  it("does not mark a service account conduit as delegated", async () => {
    const p = await server().verifyToken(await token({ sub: "usr_1", act: { sub: "svc_api" } }));
    expect(p.isDelegated).toBe(false);
    expect(p.actor).toEqual({ sub: "svc_api", kind: "service_account" });
  });

  it("is undelegated and actorless without act", async () => {
    const p = await server().verifyToken(await token());
    expect(p.isDelegated).toBe(false);
    expect(p.actor).toBeUndefined();
  });

  it("refuses an actor that is neither an agent nor a service account", async () => {
    const err = await refusal(server().verifyToken(await token({ act: { sub: "usr_2" } })));
    expect(err.code).toBe("invalid_token");
  });

  it("refuses a subject that is not a user, service account or agent", async () => {
    const err = await refusal(server().verifyToken(await token({ sub: "app_1" })));
    expect(err.code).toBe("invalid_token");
  });

  it("accepts a token from the second issuer, fetching that issuer's keys", async () => {
    const rs = server();
    const p = await rs.verifyToken(await token({}, { issuer: ISSUER_B }));
    expect(p.sub).toBe("usr_1");
    expect(net.calls).toContain(`${ISSUER_B}/oauth2/jwks`);
    expect(net.calls).not.toContain(`${ISSUER_A}/oauth2/jwks`);
  });

  it("refuses an issuer that is not configured, without fetching anything", async () => {
    const err = await refusal(server().verify(bearer(await token({}, { issuer: "https://evil.example" }))));
    expect(err.status).toBe(401);
    expect(err.wwwAuthenticate).toBe(`Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`);
    expect(net.calls).toEqual([]);
  });

  it("refuses a configured issuer's token signed by another key", async () => {
    const err = await refusal(server().verifyToken(await token({}, { signWith: "https://evil.example", kid: "a1" })));
    expect(err.code).toBe("invalid_token");
  });

  it("refuses a token for another audience", async () => {
    const err = await refusal(server().verifyToken(await token({ aud: "https://other.acme.com" })));
    expect(err.status).toBe(401);
    expect(err.code).toBe("invalid_token");
  });

  it("accepts a token whose aud is a list containing the resource", async () => {
    const p = await server().verifyToken(await token({ aud: ["app_1", RESOURCE] }));
    expect(p.sub).toBe("usr_1");
  });

  it("allows 60 s of leeway on exp by default, and none when configured so", async () => {
    const justExpired = await token({ exp: nowS() - 30 });
    await expect(server().verifyToken(justExpired)).resolves.toMatchObject({ sub: "usr_1" });

    expect((await refusal(server({ leewaySeconds: 0 }).verifyToken(justExpired))).code).toBe("invalid_token");
    expect((await refusal(server().verifyToken(await token({ exp: nowS() - 120 })))).code).toBe("invalid_token");
  });

  it("checks nbf with the same leeway", async () => {
    await expect(server().verifyToken(await token({ nbf: nowS() + 30 }))).resolves.toBeTruthy();
    expect((await refusal(server().verifyToken(await token({ nbf: nowS() + 120 })))).code).toBe("invalid_token");
  });

  it("never accepts an ID token", async () => {
    // As issued: typ JWT, aud the client.
    const idToken = await token({ aud: "app_1", nonce: "n" }, { typ: "JWT" });
    expect((await refusal(server().verifyToken(idToken))).code).toBe("invalid_token");

    // Even one naming the resource: only an at+jwt is an access token.
    const sneaky = await token({}, { typ: "JWT" });
    expect((await refusal(server().verifyToken(sneaky))).code).toBe("invalid_token");
  });

  it("refuses a token that is not a JWT", async () => {
    const err = await refusal(server().verify(bearer("not-a-jwt")));
    expect(err.status).toBe(401);
    expect(err.code).toBe("invalid_token");
  });

  it("caches the keys: no network call per request", async () => {
    const rs = server();
    await rs.verifyToken(await token());
    const after = net.calls.length;
    await rs.verifyToken(await token());
    await rs.verifyToken(await token({ sub: "svc_2" }));
    expect(net.calls.length).toBe(after);
  });
});

describe("challenges", () => {
  it("answers a missing token with 401 and resource_metadata, without an error", async () => {
    const rs = server();
    const res = (await rs.requireBearer()(new Request(RESOURCE))) as Response;

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
  });

  it("names the route's scopes on a 401", async () => {
    const res = (await server().requireBearer({ scopes: ["files:read", "files:write"] })(new Request(RESOURCE))) as Response;
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${METADATA_URL}", scope="files:read files:write"`,
    );
  });

  it("adds error=invalid_token when a token was sent but failed", async () => {
    const res = (await server().requireBearer({ scopes: ["files:read"] })(
      bearer(await token({ aud: "nope" })),
    )) as Response;
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${METADATA_URL}", scope="files:read", error="invalid_token"`,
    );
    expect(await res.json()).toMatchObject({ error: "invalid_token" });
  });

  it("treats a non-Bearer authorization header as no token", async () => {
    const res = (await server().requireBearer()(
      new Request(RESOURCE, { headers: { authorization: "Basic dXNlcjpwYXNz" } }),
    )) as Response;
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
  });

  it("answers a missing scope with 403 insufficient_scope naming every scope the route needs", async () => {
    const res = (await server().requireBearer({ scopes: ["files:read", "files:write"] })(
      bearer(await token({ scope: "files:read" })),
    )) as Response;
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer error="insufficient_scope", scope="files:read files:write", resource_metadata="${METADATA_URL}"`,
    );
  });

  it("returns the principal when the token holds every scope", async () => {
    const p = await server().requireBearer({ scopes: ["files:read"] })(bearer(await token()));
    expect(p).not.toBeInstanceOf(Response);
    expect(p).toMatchObject({ sub: "usr_1" });
  });

  it("omits resource_metadata for an identifier that is not a URL", async () => {
    const rs = server({ resource: "urn:acme:billing" });
    expect(rs.metadataUrl).toBeUndefined();

    const res = (await rs.requireBearer({ scopes: ["files:read"] })(new Request(RESOURCE))) as Response;
    expect(res.headers.get("www-authenticate")).toBe(`Bearer scope="files:read"`);

    const p = await rs.verifyToken(await token({ aud: "urn:acme:billing" }));
    expect(p.sub).toBe("usr_1");
    expect(await rs.handleWellKnown(new Request("https://x.example/.well-known/oauth-protected-resource"))).toBeNull();
  });
});

describe("protected resource metadata", () => {
  const expected = {
    resource: RESOURCE,
    authorization_servers: [ISSUER_A, ISSUER_B],
    scopes_supported: ["files:read", "files:write"],
    bearer_methods_supported: ["header"],
    resource_name: "Acme Files",
  };

  it("is built from the configuration, with no network call", async () => {
    expect(await server().metadata()).toEqual(expected);
    expect(net.calls).toEqual([]);
  });

  it("is served at the path-suffixed URL and the bare one, with caching and CORS", async () => {
    const rs = server();
    expect(rs.metadataUrl).toBe(METADATA_URL);
    expect(rs.metadataPaths).toEqual([
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]);

    for (const url of [METADATA_URL, "https://mcp.acme.com/.well-known/oauth-protected-resource"]) {
      const res = (await rs.handleWellKnown(new Request(url)))!;
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("max-age=300");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-credentials")).toBeNull();
      expect(await res.json()).toEqual(expected);
    }

    expect(await rs.handleWellKnown(new Request("https://mcp.acme.com/mcp"))).toBeNull();
  });

  it("has only the bare path for an identifier without a path", async () => {
    const rs = server({ resource: "https://api.acme.com" });
    expect(rs.metadataUrl).toBe("https://api.acme.com/.well-known/oauth-protected-resource");
    expect(rs.metadataPaths).toEqual(["/.well-known/oauth-protected-resource"]);
  });

  it("answers a CORS preflight", async () => {
    const res = (await server().handleWellKnown(
      new Request(METADATA_URL, {
        method: "OPTIONS",
        headers: { origin: "https://inspector.example", "access-control-request-headers": "mcp-protocol-version" },
      }),
    ))!;
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("mcp-protocol-version");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("exposes GET and OPTIONS route handlers", async () => {
    const rs = server();
    expect((await rs.metadataRoute.GET(new Request(METADATA_URL))).status).toBe(200);
    expect((await rs.metadataRoute.OPTIONS(new Request(METADATA_URL, { method: "OPTIONS" }))).status).toBe(204);
  });

  it("can be fetched from Pontive with the service account's credentials, and is cached", async () => {
    const rs = server({
      metadata: { fetch: { apiId: "api_1", managementUrl: MGMT, credential: { clientId: "svc_1", clientSecret: "s" } } },
    });

    const doc = await rs.metadata();
    expect(doc).toEqual({
      ...net.metadataDoc,
      authorization_servers: [ISSUER_A, ISSUER_B],
    });
    expect(net.tokenRequests).toHaveLength(1);
    expect(net.tokenRequests[0]!.get("grant_type")).toBe("client_credentials");
    expect(net.tokenRequests[0]!.get("resource")).toBe(`${MGMT}/mgmt`);
    expect(net.metadataAuth).toEqual(["Bearer mgmt-token"]);

    await rs.metadata();
    expect(net.metadataAuth).toHaveLength(1);
  });

  it("accepts a token getter as the credential", async () => {
    const rs = server({ metadata: { fetch: { apiId: "api_1", managementUrl: MGMT, credential: async () => "given" } } });
    await rs.metadata();
    expect(net.metadataAuth).toEqual(["Bearer given"]);
  });

  it("refuses fetched metadata for another resource", async () => {
    net.metadataDoc.resource = "https://elsewhere.acme.com";
    const rs = server({ metadata: { fetch: { apiId: "api_1", managementUrl: MGMT, credential: "t" } } });
    await expect(rs.metadata()).rejects.toThrow(/names https:\/\/elsewhere/);

    const res = (await rs.handleWellKnown(new Request(METADATA_URL)))!;
    expect(res.status).toBe(503);
  });
});

describe("authorization server metadata proxy", () => {
  const AS_URL = "https://mcp.acme.com/.well-known/oauth-authorization-server";

  it("is off by default", async () => {
    const rs = server();
    expect(await rs.handleWellKnown(new Request(AS_URL))).toBeNull();
    expect((await rs.authorizationServerMetadataRoute.GET(new Request(AS_URL))).status).toBe(404);
  });

  it("proxies the first issuer's document when on, and caches it", async () => {
    const rs = server({ authorizationServerMetadataProxy: true });
    const res = (await rs.handleWellKnown(new Request(AS_URL)))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ issuer: ISSUER_A, token_endpoint: `${ISSUER_A}/oauth2/token`, from: "rfc8414" });

    await rs.handleWellKnown(new Request(AS_URL));
    expect(net.calls.filter((c) => c.endsWith("/oauth-authorization-server"))).toHaveLength(1);

    const preflight = (await rs.handleWellKnown(new Request(AS_URL, { method: "OPTIONS" })))!;
    expect(preflight.status).toBe(204);
  });

  it("falls back to the OIDC discovery document", async () => {
    net.asMetadataStatus = 404;
    const res = (await server({ authorizationServerMetadataProxy: true }).handleWellKnown(new Request(AS_URL)))!;
    expect(await res.json()).toMatchObject({ issuer: ISSUER_A, jwks_uri: `${ISSUER_A}/oauth2/jwks` });
  });
});

describe("scope drift", () => {
  it("warns once per scope the configuration does not list, and never for OIDC scopes", async () => {
    const rs = server();
    await rs.verifyToken(await token({ scope: "openid offline_access files:read files:admin" }));
    await rs.verifyToken(await token({ scope: "files:admin" }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('"files:admin"');

    await rs.verifyToken(await token({ scope: "files:admin files:delete" }));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![0]).toContain('"files:delete"');
  });

  it("does not warn when no scopes are declared", async () => {
    await server({ scopes: undefined }).verifyToken(await token({ scope: "anything" }));
    expect(warn).not.toHaveBeenCalled();
  });
});

/** A Node/Express response, recorded. */
function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    ended: Promise.withResolvers<void>(),
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body?: string | Uint8Array) {
      this.body = body === undefined ? undefined : typeof body === "string" ? body : new TextDecoder().decode(body);
      this.ended.resolve();
    },
  };
  return res satisfies NodeResponseLike;
}

describe("express adapter", () => {
  it("sets req.principal and req.auth on a valid token", async () => {
    const rs = server();
    const req: Parameters<ReturnType<typeof expressRequireBearer>>[0] = {
      headers: { authorization: `Bearer ${await token()}` },
    };
    await new Promise<void>((resolve, reject) =>
      expressRequireBearer(rs, { scopes: ["files:read"] })(req, fakeRes(), (err) => (err ? reject(err) : resolve())),
    );

    expect(req.principal?.sub).toBe("usr_1");
    expect(req.auth?.clientId).toBe("app_1");
    expect(req.auth?.resource?.toString()).toBe(RESOURCE);
    expect(principalOf(req.auth)).toBe(req.principal);
  });

  it("answers a 403 itself", async () => {
    const res = fakeRes();
    const next = vi.fn();
    expressRequireBearer(server(), { scopes: ["files:write"] })(
      { headers: { authorization: `Bearer ${await token()}` } },
      res,
      next,
    );
    await res.ended.promise;

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.headers["www-authenticate"]).toBe(
      `Bearer error="insufficient_scope", scope="files:write", resource_metadata="${METADATA_URL}"`,
    );
  });

  it("serves the metadata routes and passes others through", async () => {
    const rs = server();
    const res = fakeRes();
    wellKnown(rs)({ method: "GET", originalUrl: "/.well-known/oauth-protected-resource/mcp", headers: {} }, res, () => {
      throw new Error("should not pass through");
    });
    await res.ended.promise;
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body!).resource).toBe(RESOURCE);

    await new Promise<void>((resolve) => wellKnown(rs)({ method: "GET", url: "/mcp", headers: {} }, fakeRes(), () => resolve()));
  });
});

describe("mcp adapter", () => {
  it("returns the SDK's AuthInfo with the principal in extra", async () => {
    const rs = server();
    const t = await token();
    const info = await tokenVerifier(rs).verifyAccessToken(t);

    expect(info).toMatchObject({ token: t, clientId: "app_1", scopes: ["openid", "files:read"] });
    expect(info.resource?.toString()).toBe(RESOURCE);
    expect(info.expiresAt).toBeGreaterThan(nowS() + 600);
    expect(principalOf(info)?.kind).toBe("user");
  });

  it("throws the SDK's errors", async () => {
    const rs = server();
    await expect(tokenVerifier(rs).verifyAccessToken("bad")).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(
      tokenVerifier(rs, { scopes: ["files:write"] }).verifyAccessToken(await token()),
    ).rejects.toBeInstanceOf(InsufficientScopeError);
  });

  it("works inside the SDK's requireBearerAuth, a leeway-expired token included", async () => {
    const rs = server();
    const middleware = requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] }));
    const req = { headers: { authorization: `Bearer ${await token({ exp: nowS() - 30 })}` } } as never as {
      auth?: unknown;
    };
    const next = vi.fn();
    await middleware(req as never, {} as never, next);

    expect(next).toHaveBeenCalledOnce();
    expect(principalOf(req.auth as never)?.sub).toBe("usr_1");
  });

  it("lets the SDK name the metadata URL in its challenge", async () => {
    const middleware = requireBearerAuth(bearerAuthOptions(server(), { scopes: ["files:read"] }));
    const headers: Record<string, string> = {};
    let status = 0;
    const res = {
      set: (n: string, v: string) => (headers[n] = v),
      status: (s: number) => ((status = s), res),
      json: () => res,
    };
    await middleware({ headers: {} } as never, res as never, vi.fn());

    expect(status).toBe(401);
    expect(headers["WWW-Authenticate"]).toContain(`resource_metadata="${METADATA_URL}"`);
    expect(headers["WWW-Authenticate"]).toContain(`scope="files:read"`);
  });
});
