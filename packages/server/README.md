# @pontive/pontkit-server

Server-side Pontive, on Web `Request`/`Response`.

```sh
npm install @pontive/pontkit-server
```

| Entry | For |
| --- | --- |
| `@pontive/pontkit-server` | Apps: sign-in routes, the session and safe token refresh. See [server sessions](../../docs/server-sessions.md). |
| `@pontive/pontkit-server/resource-server` | APIs and MCP servers that accept Pontive access tokens. |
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

The full guide: [Protect an MCP server with Pontive](../../docs/mcp-server.md).
