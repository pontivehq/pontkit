import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { resetOidcCaches } from "./oidc";
import {
  approvalDigest,
  ApprovalRequiredError,
  BearerError,
  createResourceServer,
  hasPermissions,
  permissionStatus,
  type ResourceServerConfig,
} from "./resource-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import {
  requireBearer as expressRequireBearer,
  requirePermission as expressRequirePermission,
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
const AUTHZ = "https://authz.us.pontive.com";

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
  /** Every AuthZEN evaluation the server asked, with its bearer. */
  evaluations: { auth: string | null; body: Record<string, unknown> }[] = [];
  /** The answer to an evaluation, a decision or a whole response; an allow by default. It may throw, as an unreachable host does. */
  evaluate: (body: Record<string, unknown>) => Record<string, unknown> | Response = () => ({ decision: true });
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

    if (url === `${AUTHZ}/access/v1/evaluation`) {
      const body = JSON.parse(init!.body as string) as Record<string, unknown>;
      this.evaluations.push({ auth: new Headers(init?.headers).get("authorization"), body });
      const answer = this.evaluate(body);
      return answer instanceof Response ? answer : Response.json(answer);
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
      approvalPermissions: [],
      scopes: ["openid", "files:read"],
      approvalScopes: [],
      isDelegated: false,
      token: t,
      audience: RESOURCE,
      claims: expect.objectContaining({ sub: "user_1", org_id: "org_1", client_id: "app_1" }),
    });
  });

  it("exposes every claim of the token, the claims template's among them", async () => {
    const rs = server();
    const p = await rs.verifyToken(await token({ legacy_user_id: "cognito-6f1c", tenant: { plan: "pro" } }));

    expect(p.claims).toMatchObject({ legacy_user_id: "cognito-6f1c", tenant: { plan: "pro" }, iss: ISSUER_A, aud: RESOURCE });
    expect(p.claims.roles).toEqual(["admin"]);
  });

  it("reads the third-party client from third_party_client, never from client_id, a relayed token's included", async () => {
    const rs = server();
    const cimd = { id: "app_mcpclient", origin: "cimd" };
    const direct = await rs.verifyToken(await token({ client_id: "https://client.example.com/oauth/metadata.json", third_party_client: cimd }));
    expect(direct.thirdPartyClient).toEqual(cimd);
    expect(direct.clientId).toBe("https://client.example.com/oauth/metadata.json");

    const relayed = await rs.verifyToken(await token({ client_id: "sa_api", act: { sub: "sa_api" }, third_party_client: cimd }));
    expect(relayed.thirdPartyClient).toEqual(cimd);

    const firstParty = await rs.verifyToken(await token());
    expect(firstParty).not.toHaveProperty("thirdPartyClient");
    for (const bad of [{ id: "" }, { id: 7, origin: "dcr" }, "app_x", null]) {
      expect(await rs.verifyToken(await token({ third_party_client: bad }))).not.toHaveProperty("thirdPartyClient");
    }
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
    // The SDK's words, never jose's: the cause keeps those for the log.
    expect(err.message).toBe("the token's signature does not verify");
    expect(err.cause).toBeInstanceOf(Error);
  });

  it("refuses a token for another audience", async () => {
    const err = await refusal(server().verifyToken(await token({ aud: "https://other.acme.com" })));
    expect(err.status).toBe(401);
    expect(err.code).toBe("invalid_token");
    expect(err.message).toBe("the token is not for this audience");
    expect(err.message).not.toContain("other.acme.com");
  });

  it("accepts a token whose aud is a list containing the resource", async () => {
    const p = await server().verifyToken(await token({ aud: ["app_1", RESOURCE] }));
    expect(p.sub).toBe("user_1");
  });

  it("allows 60 s of leeway on exp by default, and none when configured so", async () => {
    const justExpired = await token({ exp: nowS() - 30 });
    await expect(server().verifyToken(justExpired)).resolves.toMatchObject({ sub: "user_1" });

    expect((await refusal(server({ leewaySeconds: 0 }).verifyToken(justExpired))).code).toBe("invalid_token");
    const expired = await refusal(server().verifyToken(await token({ exp: nowS() - 120 })));
    expect(expired.code).toBe("invalid_token");
    expect(expired.message).toBe("the token has expired");
  });

  it("checks nbf with the same leeway", async () => {
    await expect(server().verifyToken(await token({ nbf: nowS() + 30 }))).resolves.toBeTruthy();
    const early = await refusal(server().verifyToken(await token({ nbf: nowS() + 120 })));
    expect(early.code).toBe("invalid_token");
    expect(early.message).toBe("the token is not valid yet");
  });

  it("never accepts an ID token", async () => {
    // As issued: typ JWT, aud the client.
    const idToken = await token({ aud: "app_1", nonce: "n" }, { typ: "JWT" });
    expect((await refusal(server().verifyToken(idToken))).code).toBe("invalid_token");

    // Even one naming the resource: only an at+jwt is an access token.
    const sneaky = await token({}, { typ: "JWT" });
    const typed = await refusal(server().verifyToken(sneaky));
    expect(typed.code).toBe("invalid_token");
    expect(typed.message).toBe("the token's type is not accepted");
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

describe("approvals (pontive-spec 51)", () => {
  const APPROVAL_URL = "https://acme.auth.us.pontive.app/approve?approval_request=apr_1";
  const required = (id = "apr_1") => ({
    decision: false,
    context: {
      reason: "approval_required",
      approval_request: { id, status: "pending", url: APPROVAL_URL, expires_at: "2026-12-09T05:10:00Z", retry_after: 5 },
    },
  });
  const SECRET = "pontive_sk_us_test";
  const approvals = { credential: SECRET, apiId: "api_1" };
  const gated = (overrides: Partial<ResourceServerConfig> = {}) => server({ scopes: TOOL_SCOPES, approvals, ...overrides });
  const agentToken = (claims: JWTPayload = {}) =>
    token({ sub: "user_1", act: { sub: "agt_9" }, scope: "files:write", approval_scopes: ["files:write"], ...claims });

  describe("the principal", () => {
    it("reads approval_permissions and approval_scopes", async () => {
      const p = await server().verifyToken(
        await token({ permissions: ["invoice_read"], approval_permissions: ["invoice_pay"], approval_scopes: ["files:write"] }),
      );
      expect(p.approvalPermissions).toEqual(["invoice_pay"]);
      expect(p.approvalScopes).toEqual(["files:write"]);
      expect(permissionStatus(p, "invoice_read")).toBe("granted");
      expect(permissionStatus(p, "invoice_pay")).toBe("approval_required");
      expect(permissionStatus(p, "invoice_void")).toBe("missing");
      expect(hasPermissions(p, "invoice_read")).toBe(true);
      // Fails closed: a permission that needs approval is not held.
      expect(hasPermissions(p, "invoice_read", "invoice_pay")).toBe(false);
    });
  });

  describe("requirePermission", () => {
    const pay = (t: string) => new Request("https://api.acme.com/invoices/res_inv42/pay", { method: "POST", headers: { authorization: `Bearer ${t}` }, body: JSON.stringify({ amount: 2500.0 }) });
    const route = (rs = server({ approvals })) =>
      rs.requirePermission("invoice_pay", {
        resource: (req) => ({ type: "invoice", id: new URL(req.url).pathname.split("/")[2]! }),
        summary: () => "Pay invoice INV-0042",
        details: async (req) => req.clone().json(),
      });

    it("lets a granted permission through with no network call", async () => {
      const p = await route()(pay(await token({ permissions: ["invoice_pay"] })));
      expect(p).not.toBeInstanceOf(Response);
      expect(net.evaluations).toEqual([]);
    });

    it("refuses a permission the token holds neither way with 403 insufficient_permission", async () => {
      const res = (await route()(pay(await token({ permissions: [] })))) as Response;
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(`Bearer error="insufficient_permission", resource_metadata="${METADATA_URL}"`);
      expect(net.evaluations).toEqual([]);
    });

    it("makes the action check by token for a permission in approval_permissions, and answers §7.2's 403 while approval is pending", async () => {
      net.evaluate = () => required();
      const t = await token({ permissions: [], approval_permissions: ["invoice_pay"], act: { sub: "agt_9" } });
      const res = (await route()(pay(t))) as Response;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: expect.objectContaining({ code: "approval_required", approval_request_id: "apr_1", approval_url: APPROVAL_URL, retry_after: 5 }),
      });
      expect(net.evaluations).toEqual([
        {
          auth: `Bearer ${SECRET}`,
          body: {
            subject: { type: "token", id: t, properties: { audience: RESOURCE } },
            action: { name: "invoice_pay" },
            resource: { type: "invoice", id: "res_inv42" },
            context: {
              approval: {
                summary: "Pay invoice INV-0042",
                details_digest: await approvalDigest({ amount: 2500 }),
              },
            },
          },
        },
      ]);
    });

    it("lets the call through once Pontive allows it, the token's organization as the default resource", async () => {
      const t = await token({ permissions: [], approval_permissions: ["invoice_pay"], act: { sub: "agt_9" } });
      const p = await server({ approvals }).requirePermission("invoice_pay")(pay(t));
      expect(p).not.toBeInstanceOf(Response);
      expect(net.evaluations[0]!.body).toMatchObject({ resource: { type: "org", id: "org_1" }, context: { approval: {} } });
    });

    it("asks on the root, the token's instance claim its id, when the token names no organization", async () => {
      const t = await token({ org_id: undefined, instance: "ins_1", permissions: [], approval_permissions: ["invoice_pay"] });
      expect(await server({ approvals }).requirePermission("invoice_pay")(pay(t))).not.toBeInstanceOf(Response);
      expect(net.evaluations[0]!.body.resource).toEqual({ type: "root", id: "ins_1" });
    });

    it("fails closed as approval_unavailable when the token names neither an organization nor an instance", async () => {
      const t = await token({ org_id: undefined, permissions: [], approval_permissions: ["invoice_pay"] });
      const res = (await server({ approvals }).requirePermission("invoice_pay")(pay(t))) as Response;
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("approval_unavailable");
      expect(net.evaluations).toEqual([]);
    });

    it("refuses with approval_unavailable when no credential is configured", async () => {
      const t = await token({ permissions: [], approval_permissions: ["invoice_pay"] });
      const res = (await server().requirePermission("invoice_pay")(pay(t))) as Response;
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("approval_unavailable");
    });

    it("refuses when Pontive denies the action", async () => {
      net.evaluate = () => ({ decision: false });
      const t = await token({ permissions: [], approval_permissions: ["invoice_pay"] });
      const res = (await route()(pay(t))) as Response;
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toContain("insufficient_permission");
    });

    it("guards an Express route the same way", async () => {
      net.evaluate = () => required();
      const req: Parameters<ReturnType<typeof expressRequirePermission>>[0] = {
        headers: { authorization: `Bearer ${await token({ permissions: [], approval_permissions: ["invoice_pay"] })}` },
      };
      const res = fakeRes();
      const next = vi.fn();
      expressRequirePermission(server({ approvals }), "invoice_pay", { summary: () => "Pay" })(req, res, next);
      await res.ended.promise;
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body!).error).toMatchObject({ code: "approval_required", approval_url: APPROVAL_URL });
      expect(req.principal?.approvalPermissions).toEqual(["invoice_pay"]);
      expect(net.evaluations[0]!.body.context).toEqual({ approval: { summary: "Pay" } });
    });
  });

  describe("tool gates", () => {
    it("asks nothing for a tool whose scopes are not in approval_scopes", async () => {
      const rs = gated();
      await rs.authorizeToolCall(await rs.verifyToken(await agentToken({ approval_scopes: [] })), "write_file", { path: "a" });
      expect(net.evaluations).toEqual([]);
    });

    it("checks a gated tool by token on sys_api, the scope as the action, the arguments' digest and the default summary", async () => {
      const rs = gated();
      const t = await agentToken();
      await rs.authorizeToolCall(await rs.verifyToken(t), "write_file", { path: "src/app.ts", content: "hi" });
      expect(net.evaluations).toEqual([
        {
          auth: `Bearer ${SECRET}`,
          body: {
            subject: { type: "token", id: t, properties: { audience: RESOURCE } },
            action: { name: "files:write" },
            resource: { type: "sys_api", id: "api_1" },
            context: {
              approval: {
                summary: "Call write_file",
                // pontive-spec 51 §6.2's second vector.
                details_digest: "sha256:9ce8541564051a5ff6ff293af87d70b179ba97462110a2d338ebf08aa6610ef1",
              },
              tool: "write_file",
            },
          },
        },
      ]);
    });

    it("is gated when any held scope listing the tool is, and writes the configured summary", async () => {
      const rs = gated({
        approvals: { ...approvals, summary: { move_file: ({ arguments: a }) => `Move ${String(a.from)} to ${String(a.to)}` } },
      });
      const p = await rs.verifyToken(await agentToken({ scope: "files:write files:admin", approval_scopes: ["files:admin"] }));
      await rs.authorizeToolCall(p, "move_file", { from: "a", to: "b" });
      expect(net.evaluations[0]!.body).toMatchObject({ action: { name: "files:admin" }, context: { approval: { summary: "Move a to b" } } });
    });

    it("titles the default summary from the scope's tool, and pins a retry's request", async () => {
      const rs = gated({ scopes: [...TOOL_SCOPES, { key: "tool:read_file", tools: [{ name: "read_file", title: "Read file" }] }] });
      const p = await rs.verifyToken(await agentToken({ scope: "tool:read_file", approval_scopes: ["tool:read_file"] }));
      await rs.authorizeToolCall(p, "read_file", {}, { requestId: "apr_1" });
      expect(net.evaluations[0]!.body.context).toEqual({
        approval: { summary: "Call Read file", details_digest: expect.any(String) },
        tool: "read_file",
        approval_request_id: "apr_1",
      });
    });

    it("throws ApprovalRequiredError while a person must approve", async () => {
      net.evaluate = () => required();
      const rs = gated();
      const err = await rs.authorizeToolCall(await rs.verifyToken(await agentToken()), "write_file", {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      expect(err).toMatchObject({ requestId: "apr_1", approvalUrl: APPROVAL_URL });
    });

    it("refuses a gated tool with approval_unavailable without a credential or an API id, asking nothing", async () => {
      const p = await server({ scopes: TOOL_SCOPES }).verifyToken(await agentToken());
      await expect(server({ scopes: TOOL_SCOPES }).authorizeToolCall(p, "write_file", {})).rejects.toMatchObject({ code: "approval_unavailable" });
      await expect(gated({ approvals: { credential: SECRET } }).authorizeToolCall(p, "write_file", {})).rejects.toMatchObject({
        code: "approval_unavailable",
      });
      expect(net.evaluations).toEqual([]);
    });

    it("takes the API id from metadata.fetch, the authz host from the key's region or managementUrl", async () => {
      const rs = gated({
        approvals: { credential: "sk_plain", managementUrl: `${MGMT}/v1` },
        metadata: { fetch: { apiId: "api_1", credential: "mgmt", managementUrl: MGMT } },
      });
      await rs.authorizeToolCall(await rs.verifyToken(await agentToken()), "write_file", {});
      expect(net.evaluations[0]!.body.resource).toEqual({ type: "sys_api", id: "api_1" });
      expect(() => server({ approvals: { credential: "sk_plain" } })).toThrow(/managementUrl/);
    });

    it("guards a one-tool Web route with the body's tools/call arguments, answering a JSON-RPC tool error naming the URL", async () => {
      net.evaluate = () => required();
      const rs = gated();
      const call = (t: string, body: unknown) =>
        new Request(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${t}` }, body: JSON.stringify(body) });
      const t = await agentToken();
      const res = (await rs.requireTool("write_file")(
        call(t, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_file", arguments: { path: "src/app.ts", content: "hi" } } }),
      )) as Response;
      expect(res.status).toBe(200);
      const reply = await res.json();
      expect(reply).toMatchObject({ jsonrpc: "2.0", id: 1, result: { isError: true } });
      expect(reply.result.content[0].text).toContain(APPROVAL_URL);

      // Not JSON-RPC: the 403 approval answer.
      const rest = (await rs.requireTool("write_file")(call(t, { path: "src/app.ts" }))) as Response;
      expect(rest.status).toBe(403);
      expect((await rest.json()).error).toMatchObject({ code: "approval_required", approval_request_id: "apr_1" });
      expect((net.evaluations[0]!.body.context as { approval: { details_digest: string } }).approval.details_digest).toBe(
        "sha256:9ce8541564051a5ff6ff293af87d70b179ba97462110a2d338ebf08aa6610ef1",
      );

      // Any other JSON-RPC message runs no tool and asks nothing.
      const listed = await rs.requireTool("write_file")(call(t, { jsonrpc: "2.0", id: 2, method: "tools/list" }));
      expect(listed).not.toBeInstanceOf(Response);
      expect(net.evaluations).toHaveLength(2);
    });

    describe("at the HTTP layer", () => {
      const toolCall = (id: number, name = "write_file") => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: { path: "src/app.ts", content: "hi" } },
      });
      const run = async (body: unknown, rs = gated(), options?: Parameters<typeof requireToolScopes>[1]) => {
        const req: Parameters<ReturnType<typeof requireToolScopes>>[0] = {
          method: "POST",
          headers: { authorization: `Bearer ${await agentToken()}` },
          body,
        };
        await new Promise<void>((resolve, reject) => expressRequireBearer(rs)(req, fakeRes(), (err) => (err ? reject(err) : resolve())));
        const res = fakeRes();
        const next = vi.fn();
        requireToolScopes(rs, options)(req, res, next);
        await Promise.race([res.ended.promise, vi.waitFor(() => expect(next).toHaveBeenCalled())]);
        return { res, next, req };
      };

      it("gates by default: a refused single call is a JSON-RPC tool error naming the URL, inside a 200", async () => {
        net.evaluate = () => required();
        const { res, next } = await run(toolCall(7));
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        const reply = JSON.parse(res.body!);
        expect(reply).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true } });
        expect(reply.result.content[0].text).toContain(APPROVAL_URL);
      });

      it("answers a refused batch with the 403 approval answer and a Retry-After", async () => {
        net.evaluate = () => required();
        const { res } = await run([toolCall(1), toolCall(2)]);
        expect(res.statusCode).toBe(403);
        expect(res.headers["retry-after"]).toBe("5");
        expect(JSON.parse(res.body!).error).toMatchObject({ code: "approval_required", approval_url: APPROVAL_URL });
      });

      it("refuses a gated call without a credential, rather than let it through", async () => {
        const { res, next } = await run(toolCall(1), server({ scopes: TOOL_SCOPES }));
        expect(next).not.toHaveBeenCalled();
        expect(JSON.parse(res.body!).result.content[0].text).toMatch(/unavailable/i);
      });

      it("tests scopes only with approvals: handler", async () => {
        const { next } = await run(toolCall(1), gated(), { approvals: "handler" });
        expect(next).toHaveBeenCalledWith();
        expect(net.evaluations).toEqual([]);
      });

      it("lets an allowed call through, and the handler's gate does not ask again for it", async () => {
        const rs = gated();
        const { next, req } = await run(toolCall(3), rs);
        expect(next).toHaveBeenCalledWith();
        expect(net.evaluations).toHaveLength(1);

        // The same principal, as the transport hands it to withToolScopes: that call is not asked about again…
        await rs.authorizeToolCall(req.principal!, "write_file", {}, { callId: 3 });
        expect(net.evaluations).toHaveLength(1);
        // …but another call is, and so is the same id a second time.
        await rs.authorizeToolCall(req.principal!, "write_file", {}, { callId: 3 });
        expect(net.evaluations).toHaveLength(2);
      });
    });

    describe("when Pontive cannot answer", () => {
      const refusedCredential = () => Response.json({ error: { code: "unauthorized", message: "unknown secret key" } }, { status: 401 });
      const toolCall = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "write_file", arguments: {} } });
      const run = async (body: unknown, rs = gated()) => {
        const req: Parameters<ReturnType<typeof requireToolScopes>>[0] = {
          method: "POST",
          headers: { authorization: `Bearer ${await agentToken()}` },
          body,
        };
        await new Promise<void>((resolve, reject) => expressRequireBearer(rs)(req, fakeRes(), (err) => (err ? reject(err) : resolve())));
        const res = fakeRes();
        const next = vi.fn();
        requireToolScopes(rs)(req, res, next);
        await Promise.race([res.ended.promise, vi.waitFor(() => expect(next).toHaveBeenCalled())]);
        return { res, next };
      };

      it.each([
        ["a refused credential", refusedCredential],
        ["a forbidden credential", () => Response.json({ error: { code: "forbidden" } }, { status: 403 })],
        ["a failing host", () => new Response("bad gateway", { status: 502 })],
        [
          "an unreachable host",
          () => {
            throw new TypeError("fetch failed");
          },
        ],
      ])("fails closed at the HTTP layer as approval_unavailable on %s, never a 500", async (_, answer) => {
        net.evaluate = answer;
        const single = await run(toolCall(1));
        expect(single.next).not.toHaveBeenCalled();
        expect(single.res.statusCode).toBe(200);
        const reply = JSON.parse(single.res.body!);
        expect(reply).toMatchObject({ jsonrpc: "2.0", id: 1, result: { isError: true } });
        expect(reply.result.content[0].text).toMatch(/unavailable/i);

        const batch = await run([toolCall(1), toolCall(2)]);
        expect(batch.next).not.toHaveBeenCalled();
        expect(batch.res.statusCode).toBe(403);
        expect(JSON.parse(batch.res.body!).error.code).toBe("approval_unavailable");
      });

      it("logs the refused credential once", async () => {
        net.evaluate = refusedCredential;
        const rs = gated();
        await run(toolCall(1), rs);
        await run(toolCall(2), rs);
        const logged = warn.mock.calls.filter(([m]) => m.includes("approvals:"));
        expect(logged).toHaveLength(1);
        expect(logged[0]![0]).toContain("401 unauthorized");
      });

      it("fails closed in authorizeToolCall, requirePermission and withToolScopes", async () => {
        net.evaluate = refusedCredential;
        const rs = gated();
        const p = await rs.verifyToken(await agentToken());
        await expect(rs.authorizeToolCall(p, "write_file", {})).rejects.toMatchObject({ code: "approval_unavailable" });

        const t = await token({ permissions: [], approval_permissions: ["invoice_pay"] });
        const res = (await server({ approvals }).requirePermission("invoice_pay")(
          new Request(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${t}` } }),
        )) as Response;
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe("approval_unavailable");

        const mcp = withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs);
        const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "written" }] }));
        mcp.registerTool("write_file", { description: "Write" }, handler);
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const info = authInfo(rs, p);
        const send = clientSide.send.bind(clientSide);
        clientSide.send = (message, options) => send(message, { ...options, authInfo: info });
        await mcp.connect(serverSide);
        const client = new Client({ name: "c", version: "1.0.0" });
        await client.connect(clientSide);
        const result = (await client.callTool({ name: "write_file", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toMatch(/unavailable/i);
        expect(handler).not.toHaveBeenCalled();
      });

      it("answers the caller's own token refused by Pontive as a 401 invalid_token", async () => {
        net.evaluate = () => Response.json({ error: { code: "invalid_token", message: "the token expired at 10:02:07" } }, { status: 400 });
        const { res } = await run(toolCall(1));
        expect(res.statusCode).toBe(401);
        expect(res.headers["www-authenticate"]).toContain('error="invalid_token"');
        // The SDK's words, never Pontive's.
        expect(res.body).toContain("Pontive did not accept the token");
        expect(res.body).not.toContain("10:02:07");
      });
    });

    describe("withToolScopes", () => {
      /** An SDK client, declaring URL-mode elicitation or not, whose every message carries the token's AuthInfo. */
      async function connected(rs: ReturnType<typeof gated>, opts: { elicitation?: boolean; answer?: "accept" | "decline" } = {}) {
        const server = withToolScopes(new McpServer({ name: "t", version: "1.0.0" }), rs);
        const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "written" }] }));
        server.registerTool("write_file", { title: "Write a file", description: "Write" }, handler);

        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        const info = authInfo(rs, await rs.verifyToken(await agentToken()));
        const send = clientSide.send.bind(clientSide);
        clientSide.send = (message, options) => send(message, { ...options, authInfo: info });
        await server.connect(serverSide);

        const client = new Client(
          { name: "c", version: "1.0.0" },
          { capabilities: opts.elicitation ? { elicitation: { url: {} } } : {} },
        );
        const elicited: unknown[] = [];
        if (opts.elicitation) {
          client.setRequestHandler(ElicitRequestSchema, async (request) => {
            elicited.push(request.params);
            return { action: opts.answer ?? "accept" };
          });
        }
        await client.connect(clientSide);
        const call = async () =>
          (await client.callTool({ name: "write_file", arguments: { path: "src/app.ts", content: "hi" } })) as {
            isError?: boolean;
            content: { text: string }[];
          };
        return { call, handler, elicited };
      }

      it("answers a tool error naming the URL when the client cannot elicit", async () => {
        net.evaluate = () => required();
        const { call, handler } = await connected(gated());
        const result = await call();
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain(APPROVAL_URL);
        expect(handler).not.toHaveBeenCalled();
        expect(net.evaluations[0]!.body.context).toMatchObject({ approval: { summary: "Call Write a file" }, tool: "write_file" });
      });

      it("sends URL-mode elicitation, then retries once with the request id and runs the tool when approved", async () => {
        let n = 0;
        net.evaluate = () => (n++ === 0 ? required() : { decision: true });
        const { call, handler, elicited } = await connected(gated(), { elicitation: true });
        const result = await call();
        expect(result.isError).toBeFalsy();
        expect(result.content[0]!.text).toBe("written");
        expect(handler).toHaveBeenCalledOnce();
        expect(elicited).toEqual([expect.objectContaining({ mode: "url", url: APPROVAL_URL, elicitationId: expect.any(String) })]);
        expect(net.evaluations).toHaveLength(2);
        expect(net.evaluations[1]!.body.context).toMatchObject({ approval_request_id: "apr_1" });
      });

      it("retries only once: still pending, the tool error names the URL", async () => {
        net.evaluate = () => required();
        const { call, handler, elicited } = await connected(gated(), { elicitation: true });
        const result = await call();
        expect(result.isError).toBe(true);
        expect(result.content[0]!.text).toContain(APPROVAL_URL);
        expect(elicited).toHaveLength(1);
        expect(net.evaluations).toHaveLength(2);
        expect(handler).not.toHaveBeenCalled();
      });

      it("does not retry when the user declines to open the page", async () => {
        net.evaluate = () => required();
        const { call } = await connected(gated(), { elicitation: true, answer: "decline" });
        expect((await call()).content[0]!.text).toContain(APPROVAL_URL);
        expect(net.evaluations).toHaveLength(1);
      });

      it("answers a denial and a missing credential as tool errors", async () => {
        net.evaluate = () => ({ ...required(), context: { ...required().context, reason: "approval_denied" } });
        const denied = await (await connected(gated())).call();
        expect(denied).toMatchObject({ isError: true });
        expect(denied.content[0]!.text).toMatch(/denied/);

        const unavailable = await (await connected(server({ scopes: TOOL_SCOPES }))).call();
        expect(unavailable.isError).toBe(true);
        expect(unavailable.content[0]!.text).toMatch(/unavailable/i);
      });
    });
  });
});
