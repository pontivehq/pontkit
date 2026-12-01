# @pontive/pontkit-server

Server-side Pontive, on Web `Request`/`Response`.

```sh
npm install @pontive/pontkit-server
```

| Entry | For |
| --- | --- |
| `@pontive/pontkit-server` | Apps: sign-in routes, the session and safe token refresh. See [server sessions](../../docs/server-sessions.md). |
| `@pontive/pontkit-server/resource-server` | APIs and MCP servers that accept Pontive access tokens. |
| `@pontive/pontkit-server/authorization` | Permission checks and listings for a verified principal, delegated or not. |
| `@pontive/pontkit-server/resource-server/express` | Its Express (and Node `http`) adapter. |
| `@pontive/pontkit-server/resource-server/mcp` | Its MCP TypeScript SDK adapter. Needs `@modelcontextprotocol/sdk`. |

## Resource server

Protect an API or an MCP server with tokens your Pontive instance issued for
it. Tokens are verified locally against the issuer's cached keys; missing or
failing tokens get the `401`/`403` challenges MCP clients follow; and the API's
protected resource metadata (RFC 9728) is served for you.

```ts
import { createResourceServer } from "@pontive/pontkit-server/resource-server";

const rs = createResourceServer({
  issuer: "https://acme.auth.us.pontive.app",   // or a list, for several auth domains
  resource: "https://mcp.acme.com/mcp",         // the API's identifier
  scopes: ["files:read", "files:write"],
});

// Any Web-standard handler (Next route handlers, Hono, Workers):
const guard = rs.requireBearer({ scopes: ["files:read"] });
export async function POST(request: Request) {
  const caller = await guard(request);
  if (caller instanceof Response) return caller; // 401 or 403, with WWW-Authenticate
  return Response.json({ hello: caller.sub, kind: caller.kind });
}

// The metadata routes, with CORS preflight:
// app/.well-known/oauth-protected-resource/mcp/route.ts
export const { GET, OPTIONS } = rs.metadataRoute;
```

```ts
// Express
import { requireBearer, wellKnown } from "@pontive/pontkit-server/resource-server/express";

app.use(wellKnown(rs));
app.post("/mcp", requireBearer(rs, { scopes: ["files:read"] }), (req, res) => {
  // req.principal, and req.auth for the MCP SDK's transport
});
```

```ts
// The MCP SDK's own bearer middleware
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { bearerAuthOptions, principalOf } from "@pontive/pontkit-server/resource-server/mcp";

app.post("/mcp", requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] })), handler);
// in a tool: principalOf(extra.authInfo)
```

```ts
// Per-tool scopes (tool import, pontive-spec 44 §12): a token holding any scope that lists the tool may call it
import { requireToolScopes } from "@pontive/pontkit-server/resource-server/express";
import { withToolScopes } from "@pontive/pontkit-server/resource-server/mcp";

const rs = createResourceServer({ issuer, resource, scopes: api.scopes }); // the dashboard's scopes, with their tools
app.post("/mcp", requireBearer(rs), requireToolScopes(rs), handler); // 403 insufficient_scope before the transport
const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs); // and in every handler
// Web-standard: rs.authorizeToolCalls(principal, body), or rs.requireTool(name) for a one-tool route
```

The full guide: [Protect an MCP server with Pontive](../../docs/mcp-server.md).

## Authorization checks

`createAuthorizationClient` checks permissions for the `Principal` the
resource server verified. For a **delegated** principal (an agent acting for a
user: `principal.isDelegated`, `principal.actor.kind === "agent"`), `sub` is
the user but the caller is the agent: never read or write by `principal.sub`
alone. The client sends the token, and Pontive answers for the intersection of
the user and the agent. Any other principal is checked as itself.

The client speaks AuthZEN (OpenID AuthZEN Authorization API 1.0) to the
instance's region's authz host — `POST /access/v1/evaluation`,
`/access/v1/evaluations` and `/access/v1/search/resource` on
`https://authz.{region}.pontive.com`, derived from `managementUrl` (its
`api.` label becomes `authz.`), or `authzUrl` when you set it. `managementUrl`
is read as the management API's origin: a `/v1`, `/mgmt` or `/mgmt/v1` suffix
is dropped, so the routes are `{origin}/v1/…`, and the token audience is the
origin itself, `https://api.us.pontive.com` (route review D51).

```ts
import { createAuthorizationClient } from "@pontive/pontkit-server/authorization";

const authz = createAuthorizationClient({
  managementUrl: "https://api.us.pontive.com",         // the authz host is https://authz.us.pontive.com
  issuer: "https://acme.auth.us.pontive.app",          // to exchange client credentials
  credential: { clientId: "svc_…", clientSecret: "…" }, // holds sys:authz:check; or a key, or () => token
});

await authz.check(principal, "doc:write", { type: "doc", id: "doc_1" }, { scopes: ["files:write"] });
await authz.checkBatch(principal, items);          // one answer per item, 100 per request
await authz.listAccessible(principal, { resourceType: "doc", permission: "doc:read" }); // permission required when delegated; { data, nextPageToken, total }
await authz.filterAccessible(principal, chunks, (c) => c.docId, { resourceType: "doc", permission: "doc:read" });
```

`filterAccessible` keeps the items the principal may access, in order: up to
`threshold` distinct ids (default 100, one batch request) are checked by
batch, more by listing the principal's reach (capped at 10,000 resources,
`ListingTooLargeError` beyond). The guide:
[Permission-aware RAG with Pontive](../../docs/permission-aware-rag.md).

Pontive does not interpret scopes in a check: pass `scopes` and the answer is
also held to the token's granted scopes. A refused request throws
`AuthorizationError` with `status` and the authz host's `error.code`
(`invalid_token` means the token must be obtained again; `actor_invalid`,
`actor_refused` and `delegated_permission_required` are the delegated
refusals); a denial resolves `false`. A token is never put in a URL: every
call is a `POST`, and a delegated principal is the subject
`{ "type": "token", "id": <token> }` in the body.
