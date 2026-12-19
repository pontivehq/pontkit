# Protect an MCP server with Pontive (TypeScript)

For an MCP server, or any HTTP API, that accepts tokens a Pontive instance
issued for it. Register the API in the dashboard first (*APIs*, with its
identifier and scopes). Its identifier is the server's URL, e.g.
`https://mcp.acme.com/mcp`.

`@pontive/server/resource-server` then does the rest:

- verifies each request's bearer token on your server, against the issuer's
  keys (fetched once and cached, so no network call per request);
- answers a missing or failing token with the `401` and `WWW-Authenticate`
  challenge an MCP client follows to sign the user in;
- serves your server's protected resource metadata (RFC 9728), which tells the
  client which authorization server to use;
- hands your handler the verified caller as a `Principal`.

```sh
npm install @pontive/server
```

## Configure

```ts
// pontive.ts
import { createResourceServer } from "@pontive/server/resource-server";

export const rs = createResourceServer({
  issuer: process.env.PONTIVE_ISSUER!,     // your auth domain, e.g. https://acme.auth.us.pontive.app
  resource: "https://mcp.acme.com/mcp",    // the API's identifier, exactly as registered
  scopes: ["files:read", "files:write"],   // the API's scopes
  resourceName: "Acme Files",              // optional display fields
});
```

| Option | |
| --- | --- |
| `issuer` | Your auth domain. A list when the instance has a custom auth domain beside its default one: a token from any is accepted, and each is listed in the metadata. |
| `resource` | The API's identifier. Tokens must carry it in `aud`; it is also the metadata's `resource`, so the two cannot differ. |
| `scopes` | The API's scopes, for `scopes_supported`: keys, or the scopes as the dashboard and `GET /v1/apis/{api_id}` give them (`{ key, description, tools, … }`), whose `tools` say which MCP tools each scope allows ([per tool](#per-tool-scopes)). A verified token carrying a scope not listed here is logged once, so configuration drift shows. |
| `unlistedTools` | `"deny"` (default) or `"allow"`: what `requireTool` does with a tool no scope lists ([per tool](#per-tool-scopes)). |
| `resourceName`, `resourceDocumentation`, `logoUri` | The metadata's display fields. |
| `metadata.fetch` | `{ apiId, credential, managementUrl }`: read the metadata from Pontive instead (below). |
| `approvals` | `{ credential, apiId?, managementUrl?, authzUrl?, summary? }`: how [approval gates](#approval-gates) ask Pontive. |
| `authorizationServerMetadataProxy` | Also serve `/.well-known/oauth-authorization-server`, proxying the issuer's document, for older MCP clients that ask the resource server for it. Off by default. |
| `leewaySeconds` | Clock skew allowed on `exp` and `nbf`. Default 60. |

A token is accepted only when it is a Pontive access token (`typ: at+jwt`)
signed by one of the issuers' keys, its `iss` is one of the issuers, its `aud`
contains `resource`, and it has not expired. An ID token is never accepted.

## Serve it

The metadata lives at `/.well-known/oauth-protected-resource` plus the
identifier's path (`https://mcp.acme.com/.well-known/oauth-protected-resource/mcp`),
and at the bare path too. Both answer CORS preflight, so a browser-based MCP
client can read them. `rs.metadataUrl` is the URL every challenge names.

### Express, with the MCP SDK

```ts
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requireBearer, wellKnown } from "@pontive/server/resource-server/express";
import { principalOf } from "@pontive/server/resource-server/mcp";
import { rs } from "./pontive";

const app = express();
app.use(express.json());
app.use(wellKnown(rs)); // the metadata routes

app.post("/mcp", requireBearer(rs, { scopes: ["files:read"] }), async (req, res) => {
  const server = new McpServer({ name: "acme-files", version: "1.0.0" });
  server.registerTool("list_files", { description: "List your files" }, async (extra) => {
    const caller = principalOf(extra.authInfo)!; // user_…, sa_… or agt_…
    return { content: [{ type: "text", text: `files of ${caller.sub}` }] };
  });

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
```

`requireBearer` sets `req.principal`, and `req.auth`, the SDK's `AuthInfo` with
the principal in `extra.principal`, which the transport passes to every tool as
`extra.authInfo`.

If you already use the SDK's own `requireBearerAuth`, give it Pontive's
verifier instead (the SDK then writes the challenges):

```ts
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { bearerAuthOptions } from "@pontive/server/resource-server/mcp";

app.post("/mcp", requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] })), handler);
```

`@pontive/server/resource-server/mcp` is the only entry that imports
`@modelcontextprotocol/sdk`, an optional peer dependency.

### Next.js route handlers

```ts
// app/.well-known/oauth-protected-resource/mcp/route.ts
import { rs } from "@/pontive";

export const { GET, OPTIONS } = rs.metadataRoute;
```

```ts
// app/mcp/route.ts
import { rs } from "@/pontive";

const guard = rs.requireBearer({ scopes: ["files:read"] });

export async function POST(request: Request) {
  const caller = await guard(request);
  if (caller instanceof Response) return caller; // the 401 or 403

  // ... hand the request to your MCP transport, e.g.
  // transport.handleRequest(request, { authInfo: authInfo(rs, caller) })
}
```

### Hono, Workers, Bun, Deno

Anything that speaks Web `Request`/`Response`:

```ts
app.use("*", async (c, next) => (await rs.handleWellKnown(c.req.raw)) ?? next());

app.post("/mcp", async (c) => {
  const caller = await rs.requireBearer({ scopes: ["files:read"] })(c.req.raw);
  if (caller instanceof Response) return caller;
  // ...
});
```

`rs.verify(request, { scopes })` is the same check, throwing a `BearerError`
(`status`, `wwwAuthenticate`, `toResponse()`) instead of returning a response.

## What the client sees

| Request | Answer |
| --- | --- |
| No token | `401`, `WWW-Authenticate: Bearer resource_metadata="<metadata URL>"`, plus `scope="<route scopes>"` when the route declares any |
| A token that fails (expired, another audience or issuer, an ID token, a bad signature) | the same `401`, plus `error="invalid_token"` |
| A valid token without a scope the route needs | `403`, `WWW-Authenticate: Bearer error="insufficient_scope", scope="<every scope the route needs>", resource_metadata="<metadata URL>"` |
| A `tools/call` for a tool whose scopes the token holds none of | `403`, `WWW-Authenticate: Bearer error="insufficient_scope", scope="<every scope listing the tool>", resource_metadata="<metadata URL>"`; any one of them would do |
| A `tools/call` for a tool no scope lists (`unlistedTools: "deny"`) | `403`, `WWW-Authenticate: Bearer resource_metadata="<metadata URL>"`: no scope could allow it, so the client is not asked to step up |

The MCP SDK's client answers a `403` with `error="insufficient_scope"` by
authorizing again for the scopes the challenge names (step-up), then retrying.

## Per-tool scopes

Tool import (dashboard, *APIs → Scopes → Import MCP tools*) turns your
server's `tools/list` result into scopes: one `tool:<name>` scope per tool, or
groups you name (`files:write` for `write_file` and `move_file`), each listing
the tools it allows. A tool may sit in more than one scope; a token holding
**any** scope that lists a tool may call it (pontive-spec 44 §12).

**Where the map comes from.** Give the resource server the scopes with their
tools, as the dashboard shows them or `GET /v1/apis/{api_id}` returns
them, so the check needs no credential and no network call:

```ts
export const rs = createResourceServer({
  issuer: process.env.PONTIVE_ISSUER!,
  resource: "https://mcp.acme.com/mcp",
  scopes: [
    { key: "files:write", description: "Change your files", tools: [{ name: "write_file" }, { name: "move_file" }] },
    { key: "tool:list_files", description: "List your files", tools: [{ name: "list_files" }] },
  ],
});
```

With [`metadata.fetch`](#metadata-kept-in-the-dashboard) and no tools in
`scopes`, the map is read from the API in Pontive instead
(`GET /v1/apis/{api_id}`, the same credential, `sys:api:read`) on the
first tool call, and cached for five minutes like the metadata. A failed
refresh keeps the last map.

**Refuse at the HTTP layer,** before the MCP transport sees the call, so the
refusal is the `403` a client steps up from. A tool handler can only answer
inside a `200`. In Express, after `express.json()` and `requireBearer` (or the
SDK's `requireBearerAuth` with `bearerAuthOptions`):

```ts
import { requireBearer, requireToolScopes } from "@pontive/server/resource-server/express";

app.post("/mcp", requireBearer(rs), requireToolScopes(rs), handler);
```

Anywhere else, check the parsed body yourself and hand the same body to the
transport:

```ts
const caller = await rs.requireBearer()(request);
if (caller instanceof Response) return caller;
const body = await request.json();
try {
  await rs.authorizeToolCalls(caller, body); // every tools/call in the message or batch
} catch (err) {
  if (err instanceof BearerError) return err.toResponse();
  throw err;
}
return transport.handleRequest(request, { authInfo: authInfo(rs, caller), parsedBody: body });
```

**Hold every handler to it too** with `withToolScopes`: every tool registered
on the server afterwards (`registerTool`, `tool`, and a later
`update({ callback })`) runs only for a principal holding one of its scopes,
and answers a tool error naming them otherwise. It is what holds when the
HTTP check is missed:

```ts
import { withToolScopes } from "@pontive/server/resource-server/mcp";

const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs);
server.registerTool("write_file", { description: "Write a file" }, handler);
```

| Call | |
| --- | --- |
| `rs.scopesForTool(name)` | The scopes listing the tool; empty when none does |
| `rs.authorizeTool(principal, name)` | Throws the `403` `BearerError` unless the principal holds one of them |
| `rs.authorizeToolCalls(principal, body, { approvals }?)` | `authorizeTool` and the [approval gate](#approval-gates) for every `tools/call` in a JSON-RPC message or batch; anything else passes |
| `rs.requireTool(name, { scopes }?)` | A guard for a Web-standard handler serving one tool: the principal, or the `401`/`403` response |

**A tool no scope lists** is refused by default, and logged once: a tool added
to the server after the last import stays uncallable until the import lists
it, rather than open to every token. `unlistedTools: "allow"` lets any valid
token call it.

## Approval gates

A customer can require a person's approval before an agent or a third-party
client calls a tool (pontive-spec 51): a destructive one, say. Pontive then
puts the tool's scope in the token's `approval_scopes`, and the call asks
Pontive first. Tools not gated stay local and fast.

```ts
export const rs = createResourceServer({
  issuer: process.env.PONTIVE_ISSUER!,
  resource: "https://mcp.acme.com/mcp",
  scopes: api.scopes,
  approvals: {
    credential: process.env.PONTIVE_SECRET_KEY!,  // holds sys:authz:check; a pontive_sk_ key names its region
    apiId: "api_…",                               // the API in Pontive; default metadata.fetch.apiId
    summary: {                                    // per tool, what the approver reads; default "Call {tool title}"
      write_file: ({ arguments: a }) => `Write ${String(a.path)}`,
    },
  },
});
const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs);
```

For a gated call the middleware checks by token, on
`{ type: "sys_api", id: apiId }`, with the first gated scope (in the API's
scope order) as the action, the tool's summary, and the arguments' digest:
`sha256:` and the hex SHA-256 of their canonical JSON (RFC 8785,
`approvalDigest`), which ties a one-call approval to the exact call the
approver saw.

**Where the gate runs.** Both layers gate by default, so a server that mounts
only one of them still enforces every rule:

- At the HTTP layer, `requireToolScopes(rs)` (or `rs.authorizeToolCalls`)
  answers a refused single `tools/call` with the call's own JSON-RPC result,
  a tool error naming the approval URL (HTTP `200`, `isError: true`), and a
  refused batch with the `403` approval answer. A call it lets through is not
  asked about again in the handler, so a one-call approval is spent once.
- In the handler, `withToolScopes` can also ask the client: a client that
  declared URL-mode elicitation is sent the approval page. For that, leave the
  gate to the handler with `requireToolScopes(rs, { approvals: "handler" })`
  (or `rs.authorizeToolCalls(principal, body, { approvals: "handler" })`),
  which then tests scopes only. Only do so with `withToolScopes` mounted, or
  rules go unenforced.

| Answer | What the client sees |
| --- | --- |
| Allowed (approved, or no rule matched) | The tool runs |
| Approval required, gated in the handler, and the client declared URL-mode elicitation | `elicitation/create` with `mode: "url"` and the approval page; once the client answers, the check is retried once with the request's id, and the tool runs if approved |
| Approval required otherwise, or still pending after the retry | A tool error naming the approval URL; the next call goes ahead once approved |
| Denied or expired | A tool error saying so; calling again asks again |
| No `approvals` credential, or Pontive cannot be asked (the credential refused, the authz host failing or unreachable) | A tool error, `approval_unavailable` (a batch: `403`), logged once: a rule is never skipped, and the route never answers `500` |

Outside the MCP SDK, answer an `ApprovalError` from `rs.authorizeToolCalls`
with `approvalResponse(body, err)`.

`rs.authorizeToolCall(principal, name, args)` is the gate itself; it throws
`ApprovalRequiredError` (`requestId`, `approvalUrl`, `toResponse()` for the
`403` approval answer with `Retry-After`). `rs.requireTool(name)` applies it to a one-tool
Web route.

**Permissions** work the same way for an HTTP API: a gated permission is in
the token's `approval_permissions`, not its `permissions`, and
`rs.requirePermission("invoice_pay", { resource, summary, details })` makes
the action check for it, answering `403` `approval_required` with the URL
while a person decides. The resource defaults to the token's organization,
else the root (`{ type: "root", id }`, the token's `instance` claim); a token
with neither is refused as `approval_unavailable`.

## Paid tools

A tool that costs money, or spends the customer's allowance, is decided
before it runs: may this caller do it, and is it paid for, in one request to
Pontive (pontive-spec 56). Map each paid tool beside its scopes, with
`pontive.transactions` from a `Pontive` client holding a `decision` key:

```ts
import { Pontive } from "@pontive/server";

const pontive = new Pontive(); // PONTIVE_SECRET_KEY: a key with the decision role
const server = withToolScopes(new McpServer({ name: "acme-pay", version: "1.0.0" }), rs, {
  transactions: pontive.transactions,
  tools: {
    // Priced before it runs: consumed when allowed.
    pay_invoice: {
      permission: "invoice_pay",
      resource: (args) => ({ type: "invoice", id: String(args.invoice_id) }),
      feature: "ai_credits",
      quantity: 12,
      summary: (args) => `Pay invoice ${String(args.invoice_id)}`, // what an approver reads
    },
    // Priced after it runs: the worst case is held, then settled.
    summarize: {
      permission: "document_summarize",
      resource: (args) => ({ type: "document", id: String(args.id) }),
      lines: [{ feature: "llm_output_tokens", quantity: 4096 }],
      usage: (result) => [{ feature: "llm_output_tokens", quantity: (result as Summary).structuredContent.outputTokens }],
    },
  },
});
```

- **Order.** The tool's scope and approval gates run first; then the
  decision, with the token as it was sent; then the tool. A tool outside the
  map makes no decision.
- **The transaction id**, so a retry never pays twice, is in this order: the
  map's `transactionId: (args, extra) => …` when it gives one; else the
  call's `idempotency_key` argument, when it is a string that is not empty;
  else `{h}:{requestId}`, stable across the transport's retries of one call:
  `h` the first 32 lowercase hex characters of the SHA-256 of the
  `Mcp-Session-Id`, and the JSON-RPC id, a string's value or a number as
  sent, as `sessionTransactionId(sessionId, requestId)` builds it. The
  session id is hashed whatever its length, since MCP bounds none and a
  transaction id holds at most 128 characters: agentgateway's run to 228. A
  stateless server, the one above and MCP 2026-07-28's, has no session id,
  so there a call with neither is not run: it answers a tool error asking
  for an `idempotency_key`. Declare the argument in each paid tool's input
  schema, so a client that lost an answer can repeat the call:
  `idempotency_key: z.string().optional()`.
- **The call** the decision pays for is the tool's name and its arguments as
  sent, every member kept, an `idempotency_key` too, even those the input
  schema strips; its digest goes as `call_digest`. Billing replays a
  transaction id only for the same call, at most 3 times within 24 hours,
  so a key repeated with other arguments, or too often, is refused and the
  tool is not run. The arguments are read from the `tools/call` itself, so
  wrap the server with `withToolScopes` before registering any tool: with
  paid tools, a server that already has one is refused.
- **Every call asks.** A permission in the token's claims is no local pass,
  so a revoked delegation stops paid calls at once.
- **A held tool** is settled from what `usage` reads off its result, or at
  its held lines when it reads nothing, and released when the tool throws or
  answers `isError`. Both go in the background.

| Answer | What the client sees |
| --- | --- |
| Allowed | The tool runs |
| Refused by authorization | A tool error: "The tool "pay_invoice" was not run: the agent does not hold the permission." |
| Approval required | URL-mode elicitation, or a tool error naming the URL, as for an approval gate |
| Refused by entitlement | A tool error naming the reason and the limit: "…was not run: limit reached for this agent (496 of 500 ai_credits)." Never the explanation |
| `consume_busy`, or Pontive unavailable | A tool error saying to try again |
| No transaction id: neither the map's nor `idempotency_key`, and no session | "…was not run: it has no transaction id (transaction_id_required); call again with an idempotency_key argument." |
| `idempotency_key_reused`: the key was first used for another call | "…was not run: its idempotency key was already used for a different call (idempotency_key_reused); call again with a new key." |
| `idempotency_key_exhausted`: replayed 3 times, or 24 hours on | "…was not run: its idempotency key can no longer be replayed (idempotency_key_exhausted); call again with a new key." |
| The caller's to fix, a `CallerError`: an `idempotency_key`, or the id made from the session, that is not 1 to 128 printable ASCII characters, or arguments with a number outside a double | "…was not run: it could not be decided: the call's transaction id is invalid; call again with an idempotency_key argument of 1 to 128 printable ASCII characters." |
| A function of the map threw anything but a `CallerError` | "…was not run: it could not be decided as sent." |
| Any other error: Pontive refused the request itself, or the map is wrong | "…was not run: it could not be decided." |

No error's own text reaches the client: each answer is in the SDK's words,
the same in every Pontive server SDK. A function of the map throws a
`CallerError` to tell the client what to change; the rest are logged to the
`logger` option, the resource server's by default, with the error.

An HTTP API holds a route to the same decision with `requireAndConsume` and
`requireAndHold` from `@pontive/server/resource-server/express`; see the
server README's *Paid calls*.

## The principal

```ts
type Principal = {
  sub: string;                   // user_…, sa_… or agt_…: whom the token speaks for
  kind: "user" | "service_account" | "agent";   // from the sub's prefix
  clientId: string;
  orgId?: string;
  roles: string[];
  permissions: string[];
  approvalPermissions: string[]; // held, but only with a person's approval (approval_permissions)
  scopes: string[];
  approvalScopes: string[];      // scopes whose tools need approval (approval_scopes)
  isDelegated: boolean;          // an agent acting for the user in sub
  actor?: {                      // who acts for the subject (the act claim)
    sub: string;                 // agt_… (delegated) or sa_… (an API calling downstream)
    kind: "agent" | "service_account";
    agentInstance?: string;
  };
  agentInstance?: string;        // when the subject itself is an agent
  thirdPartyClient?: {           // a third-party app's token (the third_party_client claim)
    id: string;                  // its app_ id; client_id is a CIMD client's URL
    origin: "cimd" | "dcr";
  };
  token: string;                 // the raw token
  audience: string;              // the API it was verified for: the resource server's resource
  claims: Record<string, unknown>;   // every claim of the token, the claims template's among them
};
```

`audience` is the API's identifier the token's `aud` holds. A check by token
and a decision send it to Pontive, as `subject.properties.audience` and as
`audience`, so Pontive refuses a token minted for another API of the same
instance, `invalid_token`, as a second line behind the resource server's own
`aud` check.

**A delegated principal is not the user.** When an agent holds a token for a
user (`isDelegated: true`, `actor.kind: "agent"`), `sub` is the user and
`kind` is `"user"`, but the caller is the agent, and its authority is the
intersection of the user's and the agent's. A handler that reads or writes
by `principal.sub` alone would act with the user's full authority. Check with
the authorization client instead, which sends the token and lets Pontive
evaluate the pair, or branch on `principal.isDelegated`:

```ts
import { createAuthorizationClient } from "@pontive/server/authorization";

const authz = createAuthorizationClient({
  managementUrl: "https://api.us.pontive.com",
  issuer: "https://acme.auth.us.pontive.app",
  credential: { clientId: process.env.PONTIVE_CLIENT_ID!, clientSecret: process.env.PONTIVE_CLIENT_SECRET! },
});

await authz.check(principal, "doc:write", { type: "doc", id: "doc_1" }, { scopes: ["files:write"] });
await authz.checkBatch(principal, docs.map((d) => ({ permission: "doc:read", resource: { type: "doc", id: d.id } })));
await authz.listAccessible(principal, { resourceType: "doc", permission: "doc:read" });
```

The credential must hold `sys:authz:check`. A token whose actor is neither an
agent nor a service account is refused as `invalid_token`. An `sa_` actor is a
registered API's backend calling downstream for the user: only the user is
evaluated, so it is not delegated.

**Scopes are consent, not permission.** A scope says the user let this client
do something on their behalf; whether the user may do it at all is your check,
on `roles` and `permissions` (or Pontive's authorization check). Refuse a write
the user holds no permission for, whatever scopes the token carries.

## Metadata kept in the dashboard

By default the metadata is built from your configuration and needs no
credential. To serve the scopes and display fields kept in the dashboard
instead, fetch it from Pontive; it is cached for five minutes:

```ts
createResourceServer({
  issuer: process.env.PONTIVE_ISSUER!,
  resource: "https://mcp.acme.com/mcp",
  metadata: {
    fetch: {
      apiId: "api_…",
      managementUrl: "https://api.us.pontive.com",   // your region's management API
      // The API's backend service account. A token, or a function returning one, works too.
      credential: { clientId: process.env.PONTIVE_SA_ID!, clientSecret: process.env.PONTIVE_SA_SECRET! },
    },
  },
});
```
