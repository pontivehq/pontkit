import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetOidcCaches } from "./oidc";
import { BearerError, createResourceServer, type ResourceServerConfig } from "./resource-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import {
  requireBearer as expressRequireBearer,
  requireToolScopes,
  wellKnown,
  type NodeResponseLike,
} from "./resource-server-express";
import { authInfo, bearerAuthOptions, principalOf, tokenVerifier, withToolScopes } from "./resource-server-mcp";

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
  apiDoc: Record<string, unknown> = {
    object: "api",
    id: "api_1",
    identifier: RESOURCE,
    scopes: [
      { key: "files:read", description: "Read your files", origin: "manual", tools: [] },
      {
        key: "tool:read_file",
        description: "Read a file",
        display_name: "Read file",
        origin: "tool_import",
        tools: [{ name: "read_file", title: "Read file", read_only: true, destructive: false }],
      },
    ],
  };
  apiStatus = 200;
  tokenRequests: URLSearchParams[] = [];
  metadataAuth: (string | null)[] = [];
  apiAuth: (string | null)[] = [];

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

    if (url === `${MGMT}/v1/apis/api_1/resource-metadata`) {
      this.metadataAuth.push(new Headers(init?.headers).get("authorization"));
      return Response.json(this.metadataDoc);
    }

    if (url === `${MGMT}/v1/apis/api_1`) {
      this.apiAuth.push(new Headers(init?.headers).get("authorization"));
      if (this.apiStatus !== 200) return new Response("nope", { status: this.apiStatus });
      return Response.json(this.apiDoc);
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
    sub: "user_1",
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
      sub: "user_1",
      kind: "user",
      clientId: "app_1",
      orgId: "org_1",
      roles: ["admin"],
      permissions: ["files:read"],
      scopes: ["openid", "files:read"],
      isDelegated: false,
      token: t,
      claims: expect.objectContaining({ sub: "user_1", org_id: "org_1", client_id: "app_1" }),
    });
  });

  it("exposes every claim of the token, the claims template's among them", async () => {
    const rs = server();
    const p = await rs.verifyToken(await token({ legacy_user_id: "cognito-6f1c", tenant: { plan: "pro" } }));

    expect(p.claims).toMatchObject({ legacy_user_id: "cognito-6f1c", tenant: { plan: "pro" }, iss: ISSUER_A, aud: RESOURCE });
    expect(p.claims.roles).toEqual(["admin"]);
  });

  it("tells the kind from the sub's prefix and reads agent_instance and act", async () => {
    const rs = server();
    const svc = await rs.verifyToken(await token({ sub: "sa_1", org_id: undefined }));
    expect(svc.kind).toBe("service_account");
    expect(svc.orgId).toBeUndefined();

    const agent = await rs.verifyToken(await token({ sub: "agt_1", agent_instance: "run-42" }));
    expect(agent).toMatchObject({ kind: "agent", agentInstance: "run-42" });

    const delegated = await rs.verifyToken(
      await token({ sub: "user_1", agent_instance: "ignored", act: { sub: "agt_9", agent_instance: "run-7" } }),
    );
    expect(delegated.agentInstance).toBeUndefined();
    expect(delegated.actor).toEqual({ sub: "agt_9", kind: "agent", agentInstance: "run-7" });
  });

  it("marks an agent's token for a user as delegated: the subject stays the user", async () => {
    const p = await server().verifyToken(await token({ sub: "user_1", act: { sub: "agt_9", agent_instance: "run-7" } }));
    expect(p.isDelegated).toBe(true);
    expect(p.kind).toBe("user");
    expect(p.sub).toBe("user_1");
    if (!p.isDelegated) throw new Error("narrowing");
    expect(p.actor).toEqual({ sub: "agt_9", kind: "agent", agentInstance: "run-7" });
  });

  it("does not mark a service account conduit as delegated", async () => {
    const p = await server().verifyToken(await token({ sub: "user_1", act: { sub: "sa_api" } }));
    expect(p.isDelegated).toBe(false);
    expect(p.actor).toEqual({ sub: "sa_api", kind: "service_account" });
  });

  it("is undelegated and actorless without act", async () => {
    const p = await server().verifyToken(await token());
    expect(p.isDelegated).toBe(false);
    expect(p.actor).toBeUndefined();
  });

  it("refuses an actor that is neither an agent nor a service account", async () => {
    const err = await refusal(server().verifyToken(await token({ act: { sub: "user_2" } })));
    expect(err.code).toBe("invalid_token");
  });

  it("refuses a subject that is not a user, service account or agent", async () => {
    const err = await refusal(server().verifyToken(await token({ sub: "app_1" })));
    expect(err.code).toBe("invalid_token");
  });

  it("accepts a token from the second issuer, fetching that issuer's keys", async () => {
    const rs = server();
    const p = await rs.verifyToken(await token({}, { issuer: ISSUER_B }));
    expect(p.sub).toBe("user_1");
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
    expect(p.sub).toBe("user_1");
  });

  it("allows 60 s of leeway on exp by default, and none when configured so", async () => {
    const justExpired = await token({ exp: nowS() - 30 });
    await expect(server().verifyToken(justExpired)).resolves.toMatchObject({ sub: "user_1" });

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
    await rs.verifyToken(await token({ sub: "sa_2" }));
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
    expect(p).toMatchObject({ sub: "user_1" });
  });

  it("omits resource_metadata for an identifier that is not a URL", async () => {
    const rs = server({ resource: "urn:acme:billing" });
    expect(rs.metadataUrl).toBeUndefined();

    const res = (await rs.requireBearer({ scopes: ["files:read"] })(new Request(RESOURCE))) as Response;
    expect(res.headers.get("www-authenticate")).toBe(`Bearer scope="files:read"`);

    const p = await rs.verifyToken(await token({ aud: "urn:acme:billing" }));
    expect(p.sub).toBe("user_1");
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
      metadata: { fetch: { apiId: "api_1", managementUrl: MGMT, credential: { clientId: "sa_1", clientSecret: "s" } } },
    });

    const doc = await rs.metadata();
    expect(doc).toEqual({
      ...net.metadataDoc,
      authorization_servers: [ISSUER_A, ISSUER_B],
    });
    expect(net.tokenRequests).toHaveLength(1);
    expect(net.tokenRequests[0]!.get("grant_type")).toBe("client_credentials");
    expect(net.tokenRequests[0]!.get("resource")).toBe(MGMT);
    expect(net.metadataAuth).toEqual(["Bearer mgmt-token"]);

    await rs.metadata();
    expect(net.metadataAuth).toHaveLength(1);
  });

  it("reads managementUrl with a /v1, /mgmt or /mgmt/v1 suffix as the bare origin", async () => {
    for (const suffix of ["/v1", "/mgmt/", "/mgmt/v1"]) {
      net.tokenRequests = [];
      net.metadataAuth = [];
      const rs = server({
        metadata: { fetch: { apiId: "api_1", managementUrl: `${MGMT}${suffix}`, credential: { clientId: "sa_1", clientSecret: "s" } } },
      });
      await rs.metadata();
      expect(net.tokenRequests[0]!.get("resource")).toBe(MGMT);
      expect(net.metadataAuth).toEqual(["Bearer mgmt-token"]);
    }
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

    expect(req.principal?.sub).toBe("user_1");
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
    expect(principalOf(req.auth as never)?.sub).toBe("user_1");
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

/** Scopes as the management API returns them: two groups sharing a tool, and a tool scope of its own. */
const TOOL_SCOPES = [
  { key: "files:read", description: "Read your files", origin: "manual" as const, tools: [] },
  {
    key: "files:write",
    description: "Change your files",
    origin: "tool_import" as const,
    tools: [
      { name: "write_file", read_only: false, destructive: true },
      { name: "move_file", read_only: false, destructive: true },
    ],
  },
  {
    key: "files:admin",
    description: "Manage your files",
    origin: "tool_import" as const,
    tools: [{ name: "move_file", read_only: false, destructive: true }],
  },
  {
    key: "tool:list_files",
    description: "List your files",
    display_name: "List files",
    origin: "tool_import" as const,
    tools: [{ name: "list_files", title: "List files", read_only: true, destructive: false }],
  },
];

describe("tool scopes", () => {
  const toolServer = (overrides: Partial<ResourceServerConfig> = {}) => server({ scopes: TOOL_SCOPES, ...overrides });
  const principal = async (scope: string, rs = toolServer()) => rs.verifyToken(await token({ scope }));

  it("maps a tool to every scope listing it, from the configured scopes", async () => {
    const rs = toolServer();
    expect(await rs.scopesForTool("move_file")).toEqual(["files:write", "files:admin"]);
    expect(await rs.scopesForTool("list_files")).toEqual(["tool:list_files"]);
    expect(await rs.scopesForTool("nope")).toEqual([]);
    expect(net.calls.some((c) => c.includes("/mgmt/"))).toBe(false);
  });

  it("lists the configured scopes' keys in the metadata", async () => {
    expect((await toolServer().metadata()).scopes_supported).toEqual([
      "files:read",
      "files:write",
      "files:admin",
      "tool:list_files",
    ]);
  });

  it("accepts a token holding any one of the tool's scopes", async () => {
    const rs = toolServer();
    await expect(rs.authorizeTool(await principal("files:admin", rs), "move_file")).resolves.toBeUndefined();
    await expect(rs.authorizeTool(await principal("files:write", rs), "move_file")).resolves.toBeUndefined();
  });

  it("refuses a token holding none, naming every scope that lists the tool", async () => {
    const rs = toolServer();
    const err = await refusal(rs.authorizeTool(await principal("files:read", rs), "move_file"));
    expect(err.status).toBe(403);
    expect(err.code).toBe("insufficient_scope");
    expect(err.wwwAuthenticate).toBe(
      `Bearer error="insufficient_scope", scope="files:write files:admin", resource_metadata="${METADATA_URL}"`,
    );
  });

  it("refuses a tool no scope lists, without asking for a step-up, and warns once", async () => {
    const rs = toolServer();
    const p = await principal("files:read files:write", rs);
    const err = await refusal(rs.authorizeTool(p, "delete_everything"));
    expect(err.status).toBe(403);
    expect(err.wwwAuthenticate).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
    await refusal(rs.authorizeTool(p, "delete_everything"));
    expect(warn.mock.calls.filter(([m]) => m.includes("delete_everything"))).toHaveLength(1);
  });

  it("lets any valid token call an unlisted tool when unlistedTools is allow", async () => {
    const rs = toolServer({ unlistedTools: "allow" });
    await expect(rs.authorizeTool(await principal("files:read", rs), "delete_everything")).resolves.toBeUndefined();
  });

  it("checks every tools/call in a message or batch and passes anything else", async () => {
    const rs = toolServer();
    const p = await principal("tool:list_files", rs);
    const call = (name: string, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name } });

    await expect(rs.authorizeToolCalls(p, call("list_files"))).resolves.toBeUndefined();
    await expect(rs.authorizeToolCalls(p, { jsonrpc: "2.0", id: 1, method: "tools/list" })).resolves.toBeUndefined();
    await expect(rs.authorizeToolCalls(p, { jsonrpc: "2.0", method: "notifications/initialized" })).resolves.toBeUndefined();
    await expect(rs.authorizeToolCalls(p, undefined)).resolves.toBeUndefined();

    const err = await refusal(rs.authorizeToolCalls(p, [call("list_files", 1), call("write_file", 2)]));
    expect(err.wwwAuthenticate).toContain(`scope="files:write"`);
  });

  it("guards a Web-standard handler with requireTool", async () => {
    const rs = toolServer();
    const guard = rs.requireTool("write_file");

    const refused = await guard(bearer(await token({ scope: "files:read" })));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
    expect((refused as Response).headers.get("www-authenticate")).toContain(`scope="files:write"`);

    const missing = (await guard(new Request(RESOURCE, { method: "POST" }))) as Response;
    expect(missing.status).toBe(401);

    const ok = await guard(bearer(await token({ scope: "files:write" })));
    expect(ok).not.toBeInstanceOf(Response);
  });

  describe("fetched from Pontive", () => {
    const fetchServer = (overrides: Partial<ResourceServerConfig> = {}) =>
      server({
        scopes: undefined,
        metadata: { fetch: { apiId: "api_1", credential: "mgmt-key", managementUrl: MGMT } },
        ...overrides,
      });

    it("reads the API's scopes once with the metadata credential, and caches them", async () => {
      const rs = fetchServer();
      expect(await rs.scopesForTool("read_file")).toEqual(["tool:read_file"]);
      expect(await rs.scopesForTool("read_file")).toEqual(["tool:read_file"]);
      await rs.authorizeTool(await rs.verifyToken(await token({ scope: "tool:read_file" })), "read_file");

      expect(net.apiAuth).toEqual(["Bearer mgmt-key"]);
    });

    it("reads the API from the bare origin when managementUrl carries /v1", async () => {
      const rs = fetchServer({ metadata: { fetch: { apiId: "api_1", credential: "mgmt-key", managementUrl: `${MGMT}/v1/` } } });
      expect(await rs.scopesForTool("read_file")).toEqual(["tool:read_file"]);
      expect(net.apiAuth).toEqual(["Bearer mgmt-key"]);
    });

    it("prefers configured tools and then never fetches", async () => {
      const rs = fetchServer({ scopes: TOOL_SCOPES });
      expect(await rs.scopesForTool("read_file")).toEqual([]);
      expect(net.apiAuth).toEqual([]);
    });

    it("refuses an API for another resource", async () => {
      net.apiDoc = { ...net.apiDoc, identifier: "https://other.example/mcp" };
      await expect(fetchServer().scopesForTool("read_file")).rejects.toThrow(/other\.example/);
    });

    it("keeps the last good map when a refresh fails", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const rs = fetchServer();
        expect(await rs.scopesForTool("read_file")).toEqual(["tool:read_file"]);
        net.apiStatus = 500;
        vi.setSystemTime(Date.now() + 6 * 60 * 1000);
        expect(await rs.scopesForTool("read_file")).toEqual(["tool:read_file"]);
        expect(net.apiAuth).toHaveLength(2);
        expect(warn.mock.calls.some(([m]) => m.includes("api scopes refresh failed"))).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("express requireToolScopes", () => {
    const run = async (scope: string, body: unknown, rs = toolServer()) => {
      const req: Parameters<ReturnType<typeof requireToolScopes>>[0] = {
        method: "POST",
        headers: { authorization: `Bearer ${await token({ scope })}` },
        body,
      };
      await new Promise<void>((resolve, reject) =>
        expressRequireBearer(rs)(req, fakeRes(), (err) => (err ? reject(err) : resolve())),
      );
      const res = fakeRes();
      const next = vi.fn();
      requireToolScopes(rs)(req, res, next);
      await Promise.race([res.ended.promise, vi.waitFor(() => expect(next).toHaveBeenCalled())]);
      return { res, next };
    };
    const call = (name: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } });

    it("answers a call the token may not make with 403 insufficient_scope", async () => {
      const { res, next } = await run("files:read", call("write_file"));
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(res.headers["www-authenticate"]).toBe(
        `Bearer error="insufficient_scope", scope="files:write", resource_metadata="${METADATA_URL}"`,
      );
      expect(JSON.parse(res.body!).error).toBe("insufficient_scope");
    });

    it("passes a call the token may make, and other messages", async () => {
      expect((await run("files:admin", call("move_file"))).next).toHaveBeenCalledWith();
      expect((await run("files:read", { jsonrpc: "2.0", id: 1, method: "tools/list" })).next).toHaveBeenCalledWith();
    });

    it("reads the principal from the SDK's req.auth too", async () => {
      const rs = toolServer();
      const p = await rs.verifyToken(await token({ scope: "files:read" }));
      const res = fakeRes();
      requireToolScopes(rs)({ method: "POST", headers: {}, auth: authInfo(rs, p), body: call("write_file") }, res, vi.fn());
      await res.ended.promise;
      expect(res.statusCode).toBe(403);
    });

    it("is a configuration error without a principal or a parsed body", async () => {
      const next = vi.fn();
      requireToolScopes(toolServer())({ method: "POST", headers: {}, body: {} }, fakeRes(), next);
      expect(next.mock.calls[0]![0]).toBeInstanceOf(Error);

      const rs = toolServer();
      const p = await rs.verifyToken(await token());
      const next2 = vi.fn();
      requireToolScopes(rs)({ method: "POST", headers: {}, principal: p }, fakeRes(), next2);
      expect(String(next2.mock.calls[0]![0])).toContain("express.json()");
    });
  });

  describe("withToolScopes", () => {
    /** A server with the wrapper, connected in memory; `call` sends a tools/call with the given token's AuthInfo. */
    async function connected(register: (server: McpServer) => void, rs = toolServer()) {
      const server = withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs);
      register(server);
      const [client, serverSide] = InMemoryTransport.createLinkedPair();
      const replies = new Map<number, PromiseWithResolvers<JSONRPCMessage>>();
      client.onmessage = (m) => {
        if ("id" in m && typeof m.id === "number") replies.get(m.id)?.resolve(m);
      };
      await server.connect(serverSide);
      await client.start();

      let id = 0;
      const call = async (name: string, scope: string | null, args?: Record<string, unknown>) => {
        const reply = Promise.withResolvers<JSONRPCMessage>();
        replies.set(++id, reply);
        const info = scope === null ? undefined : authInfo(rs, await rs.verifyToken(await token({ scope })));
        await client.send(
          { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args ?? {} } },
          info ? { authInfo: info } : undefined,
        );
        const m = (await reply.promise) as { result?: { isError?: boolean; content: { text: string }[] } };
        return m.result!;
      };
      return { server, call };
    }

    const ok = { content: [{ type: "text" as const, text: "ok" }] };

    it("runs a registerTool handler only for a token holding a scope that lists the tool", async () => {
      const handler = vi.fn(async () => ok);
      const { call } = await connected((s) => s.registerTool("write_file", { description: "Write" }, handler));

      const refused = await call("write_file", "files:read");
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain("files:write");
      expect(handler).not.toHaveBeenCalled();

      expect((await call("write_file", "files:write")).isError).toBeFalsy();
      expect(handler).toHaveBeenCalledOnce();
    });

    it("gates tool() too, an input schema's args included, and refuses a call without a principal", async () => {
      const { z } = await import("zod");
      const handler = vi.fn(async ({ path }: { path: string }) => ({ content: [{ type: "text" as const, text: path }] }));
      const { call } = await connected((s) => s.tool("move_file", { path: z.string() }, handler));

      expect((await call("move_file", "files:admin", { path: "/a" })).content[0]!.text).toBe("/a");
      expect((await call("move_file", null, { path: "/a" })).isError).toBe(true);
      expect(handler).toHaveBeenCalledOnce();
    });

    it("keeps the gate across update({ callback }) and follows a rename", async () => {
      const first = vi.fn(async () => ok);
      const second = vi.fn(async () => ok);
      let registered!: ReturnType<McpServer["registerTool"]>;
      const { call } = await connected((s) => {
        registered = s.registerTool("write_file", { description: "Write" }, first);
      });

      registered.update({ callback: second as never });
      expect((await call("write_file", "files:read")).isError).toBe(true);
      expect(second).not.toHaveBeenCalled();

      registered.update({ name: "list_files" });
      expect((await call("list_files", "tool:list_files")).isError).toBeFalsy();
      expect(second).toHaveBeenCalledOnce();
      expect(first).not.toHaveBeenCalled();
    });
  });
});
