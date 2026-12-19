# @pontive/server

The Pontive SDK for TypeScript servers, on Web `Request`/`Response`. The same SDK
for Python is [`pontive`](https://pypi.org/project/pontive/) and for Go
[`github.com/pontivehq/pontive-go`](https://github.com/pontivehq/pontive-go).

```sh
npm install @pontive/server
```

| Entry | For |
| --- | --- |
| `@pontive/server` | Apps: sign-in routes, the session and safe token refresh. See [server sessions](https://www.pontive.com/docs/sdk/server-sessions). |
| `@pontive/server/resource-server` | APIs and MCP servers that accept Pontive access tokens. |
| `@pontive/server/authorization` | Permission checks and listings for a verified principal, delegated or not. |
| `@pontive/server/management` | The management API client, `new Pontive({ secretKey })` (also exported from `@pontive/server`). |
| `@pontive/server/express` | Express 5 middleware for both jobs: `pontiveRoutes`, `pontiveSession`, `getSession` and `requireSession` for sign-in, and the resource server's `requireBearer` and the rest. |
| `@pontive/server/resource-server/express` | The resource server's Express (and Node `http`) adapter alone. |
| `@pontive/server/resource-server/mcp` | Its MCP TypeScript SDK adapter. Needs `@modelcontextprotocol/sdk`. |
| `@pontive/server/ai` | The metered LLM client's errors, presets and types; the client is `pontive.ai`. Needs no provider SDK. |

## Calling your API

An app that calls an API of yours (a registered API) signs in for it: `api`
names the API's identifier and the scopes to ask for. Sign-in then sends the
identifier as the RFC 8707 `resource`, so the session's access token is
addressed to the API and refreshed for it. One API per sign-in; the widgets
draw their own tokens and are unaffected.

```ts
const auth = createServerAuth({
  api: { resource: process.env.PONTIVE_API_IDENTIFIER, scopes: ["read"] },
});

const session = await auth.getSession(request.headers.get("cookie"));
await fetch("https://api.acme.com/data", {
  headers: { authorization: `Bearer ${session.accessToken}` },
});
```

The API checks the token with the resource server below. `@pontive/nextjs`'s
`pontiveAuth()` takes the same option.

## Resource server

Protect an API or an MCP server with tokens your Pontive instance issued for
it. Tokens are verified locally against the issuer's cached keys; missing or
failing tokens get the `401`/`403` challenges MCP clients follow; and the API's
protected resource metadata (RFC 9728) is served for you.

```ts
import { createResourceServer } from "@pontive/server/resource-server";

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
import { requireBearer, wellKnown } from "@pontive/server/resource-server/express";

app.use(wellKnown(rs));
app.post("/mcp", requireBearer(rs, { scopes: ["files:read"] }), (req, res) => {
  // req.principal, and req.auth for the MCP SDK's transport
});
```

```ts
// The MCP SDK's own bearer middleware
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { bearerAuthOptions, principalOf } from "@pontive/server/resource-server/mcp";

app.post("/mcp", requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] })), handler);
// in a tool: principalOf(extra.authInfo)
```

```ts
// Per-tool scopes (tool import, pontive-spec 44 §12): a token holding any scope that lists the tool may call it
import { requireToolScopes } from "@pontive/server/resource-server/express";
import { withToolScopes } from "@pontive/server/resource-server/mcp";

const rs = createResourceServer({ issuer, resource, scopes: api.scopes }); // the dashboard's scopes, with their tools
app.post("/mcp", requireBearer(rs), requireToolScopes(rs), handler); // 403 insufficient_scope before the transport
const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs); // and in every handler
// Web-standard: rs.authorizeToolCalls(principal, body), or rs.requireTool(name) for a one-tool route
// Approval gates on tools (pontive-spec 51 §10.2): createResourceServer({ …, approvals: { credential, apiId } })
```

The full guide: [Protect an MCP server with Pontive](https://www.pontive.com/docs/sdk/mcp-server).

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
import { createAuthorizationClient } from "@pontive/server/authorization";

const authz = createAuthorizationClient({
  managementUrl: "https://api.us.pontive.com",         // the authz host is https://authz.us.pontive.com
  issuer: "https://acme.auth.us.pontive.app",          // to exchange client credentials
  credential: { clientId: "sa_…", clientSecret: "…" }, // holds sys:authz:check; or a key, or () => token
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
[Permission-aware RAG with Pontive](https://www.pontive.com/docs/sdk/permission-aware-rag).

Pontive does not interpret scopes in a check: pass `scopes` and the answer is
also held to the token's granted scopes. A refused request throws
`AuthorizationError` with `status` and the authz host's `error.code`
(`invalid_token` means the token must be obtained again; `actor_invalid`,
`actor_refused` and `delegated_permission_required` are the delegated
refusals; `authz_unavailable` means the host could not be reached or the
credential not exchanged); a denial resolves `false`. In the resource
server's approval gates any of these but `invalid_token` fails closed as
`approval_unavailable`, logged once. A token is never put in a URL: every
call is a `POST`, and a delegated principal is the subject
`{ "type": "token", "id": <token>, "properties": { "audience": <principal.audience> } }`
in the body. `principal.audience` is the API's identifier the resource server
verified the token for, its `resource`: Pontive refuses a token whose `aud`
lacks it, `invalid_token`, so a token minted for another API of the instance
is refused too (pontive-spec 58 §12 finding 2).

## Filtering your own tables

When you keep your own copy of your organizations and resources, such as a
`docs` table or a vector store's chunks, `pontive.authz.filter()` asks Pontive
which of them a user, an agent or a service account may see, once, and gives
it as SQL for your own query (`POST /v1/resource-filters` on the authz host,
pontive-spec 60):

```ts
import { Pontive } from "@pontive/server";

const pontive = new Pontive({ secretKey: process.env.PONTIVE_SECRET_KEY });

const filter = await pontive.authz.filter({
  subject: { type: "user", id: userId },
  action: "doc:read",
  resource: { type: "doc" },
  context: {
    identify_by: { organizations: "external_id", resources: "external_id" }, // name rows by your own ids
    more_actions: ["doc:update"],               // up to 5, each a column in `select`
  },
});

const { select, where, params } = filter.toSql({
  dialect: "postgres",                          // or "mysql", "sqlite"
  columns: { id: "d.id", organization: "d.org_id", ancestors: "d.ancestor_ids" },
  actions: { "doc:update": "can_update" },
});
await db.query(`SELECT d.*, ${select} FROM docs d WHERE ${where}`, params);
```

Every value is a parameter, `params` in the order of `select` then `where`;
a Postgres query with its own parameters first starts ours at `paramStart`.
The answer is `all`, `none`, or conditions on organizations, subtrees and
resources, and the helper renders each:

- **The columns it needs.** `id`, the row's Pontive id or `external_id`;
  `organization`, its organization's; `ancestors`, the ids of the resources
  above it, root side first (a `text[]` in Postgres, a JSON array in MySQL and
  SQLite). Where your copy names resources by **external id**, an ancestor is
  `type:external_id`, such as `folder:12`, because an external id is unique
  only within its type: a folder `12` and a project `12` are different
  ancestors. Pontive ids are unique, so they stay bare. A copy that keeps only
  a parent column gives `parent` and a `hierarchy`
  (`{ table, id, parent, type }`) instead, and the helper walks it with a
  recursive query. A condition whose column you did not give throws: the
  helper never admits more than the answer does.
- **Suspended organizations are excluded for you.** When the answer is
  everything, it names the suspended organizations and the SQL leaves them
  out. If you keep each organization's status yourself, ask with
  `context.exclude_suspended: false` and exclude them in your own query.
- **Why a row is shown.** `filter.explain({ id, organization, ancestors })`
  names the entry that admits it, with its roles, or `null`; with an action,
  that action's filter. `ancestors` is an array: a JSON column read back as
  text is parsed first. Why a row is not shown is `POST /v1/authz/explain`.
- **Keeping it.** An answer may be kept for its `max-age` (10 s). Pass it
  back as `previous` and Pontive answers `304` when nothing changed, which
  gives you the same filter: `await pontive.authz.filter(request, { previous })`.
  `ResourceFilter.from(answer)` reads an answer you fetched some other way.

A filter decides what a list, a search or a retrieval shows. **Opening,
changing, deleting, sharing or exporting a row, and any tool an agent calls on
one, takes a live check** (`createAuthorizationClient().check`), as a row may
have changed since the filter was made.

**MySQL and MariaDB: compare ids as stored.** Give the copy's id,
organization and parent columns a binary collation (`utf8mb4_bin` or
`utf8mb4_0900_bin`). The default ignores case and accents, so
`org_id IN ('acct-7')` would also admit rows of `ACCT-7`, another
organization. The helpers write no `COLLATE`, which would lose the column's
index; the column's collation is the rule, for `toSql` and every ORM below.

Each ORM has its own entry, taking `columns` in the ORM's own terms and
`actions` as `toSql` does. Every action column is true or false, never NULL,
and anything an adapter cannot write throws `ResourceFilterError` rather than
admitting more.

### Prisma

```ts
import { toPrisma } from "@pontive/server/prisma";

const access = toPrisma(filter, {
  provider: "postgresql",                       // or "mysql", "sqlite"
  columns: { id: "id", organization: "orgId", ancestors: "ancestorIds" }, // field names
  actions: { "doc:update": "canUpdate" },
});
const rows = await prisma.doc.findMany({ where: { AND: [{ title: { contains: q } }, access.where] } });
const shown = rows.map((row) => ({ ...row, ...access.flags(row) })); // canUpdate: true or false
```

`ancestors` is a `String[]` on PostgreSQL and a `Json` array on MySQL. A
Prisma where has no action columns, so `flags(row)` reads each action from
the fetched row by `explain`'s rule: select every mapped field, or it throws
`missing_column` rather than answering false. Prisma cannot write two things,
and they throw `invalid_option`: a parent-only copy (`hierarchy`), and on
SQLite a filter that needs the ancestors (its Json filter has no array match).
For either, use `filter.toSql` with `prisma.$queryRaw`. Prisma binds one
placeholder per id.

### Drizzle

```ts
import { and } from "drizzle-orm";
import { toDrizzle } from "@pontive/server/drizzle";

const access = toDrizzle(filter, {
  columns: { id: docs.id, organization: docs.orgId, ancestors: docs.ancestorIds },
  actions: { "doc:update": "canUpdate" },
});
const rows = await db.select({ id: docs.id, title: docs.title, ...access.select }).from(docs).where(and(mine, access.where));
```

The database is read from the columns (Postgres, MySQL or SQLite); a parent-only
copy gives `parent` and `hierarchy: { table: folders, id: folders.id, parent:
folders.parentId, type: "folder" }`. Each action column reads as a boolean.
`drizzle-orm` 0.45 is an optional peer dependency.

### TypeORM

```ts
import { toTypeOrm } from "@pontive/server/typeorm";

const qb = dataSource.getRepository(Doc).createQueryBuilder("d").where("d.title LIKE :q", { q });
const access = toTypeOrm(filter, {
  dataSource,                                   // postgres, mysql, mariadb, sqlite, better-sqlite3 or sqljs
  columns: { id: "d.id", organization: "d.orgId", ancestors: "d.ancestorIds" },
  actions: { "doc:update": "can_update" },
});
qb.andWhere(access.where, access.parameters);
for (const [alias, expression] of Object.entries(access.select)) qb.addSelect(expression, alias);
const rows = await qb.getRawMany();
```

Query builders only: `find()` has no action columns, and an empty condition
list there returns every row. `columns` are the builder's `alias.property`
paths, `hierarchy` takes database names, and every call names its parameters
apart, so two filters in one builder never bind each other's values. With
`getRawMany()` an action column is `true`/`false` on Postgres and the number
`1`/`0` on MySQL, MariaDB and SQLite. TypeORM 0.3.20 and later, and 1.x.

## Agent approvals

A customer can require a person's approval before an agent or a third-party
client does an action: paying an invoice, a destructive MCP tool. Pontive's
check then answers neither yes nor no but **approval required**, with a page
for the approver; the caller retries once approved.

```ts
import { approvalDigest, ApprovalRequiredError } from "@pontive/server/authorization";

try {
  // An action check: you are about to act. Only this creates (or spends) an approval request.
  const ok = await authz.check(principal, "invoice_pay", { type: "invoice", id }, {
    approval: { summary: "Pay invoice INV-0042, $2,500.00 to Globex", detailsDigest: await approvalDigest(body) },
  });
  if (!ok) return new Response("forbidden", { status: 403 });
} catch (err) {
  // 403 { error: { code: "approval_required", approval_request_id, approval_url, retry_after } }
  if (err instanceof ApprovalRequiredError) return err.toResponse();
  throw err;
}
```

- **Checks.** `check` throws `ApprovalRequiredError` (`requestId`,
  `approvalUrl`, `expiresAt`, `retryAfter`), and `ApprovalDeniedError` after a
  denial or an expiry. `checkBatch` and `filterAccessible` answer gated items
  `false` (left out); with `onApprovalRequired: "throw"` they throw one
  `ApprovalRequiredError` naming every gated item (`items`, and `answers` for
  a batch). They never create a request. An action check always sends the
  token, so a connected app is gated like an agent.
- **Permissions from the token.** For a gated caller a gated permission leaves
  the token's `permissions` for `approval_permissions`.
  `permissionStatus(principal, key)` answers `"granted"`,
  `"approval_required"` or `"missing"`; `hasPermissions` is true only for
  granted ones. `rs.requirePermission(key, { resource, summary, details })`
  (or Express's `requirePermission(rs, key, …)`) passes a granted permission
  with no network call and makes the action check for one that needs approval,
  on the token's organization, else the root named by its `instance` claim.
- **MCP tools.** A tool whose scope is in the token's `approval_scopes` is
  checked with Pontive (`rs.authorizeToolCall`): the arguments' SHA-256 digest
  of their canonical JSON (RFC 8785), a per-tool summary (`approvals.summary`,
  default "Call {tool title}"). `requireToolScopes` gates at the HTTP layer by
  default, answering a JSON-RPC tool error naming the URL; with
  `{ approvals: "handler" }` it leaves the gate to `withToolScopes`, which
  sends a client that declared URL-mode elicitation the approval page and
  retries once.
- **Configure** `approvals: { credential: process.env.PONTIVE_SECRET_KEY, apiId: "api_…" }`
  on the resource server. Without it a gated call is refused with
  `approval_unavailable` rather than let through.
- **Asking first (CIBA).** An agent that knows it needs approval calls
  `requestApproval()` (from `@pontive/server`): `/oauth2/bc-authorize`, then
  the token endpoint polled until the person decides.

```ts
import { requestApproval } from "@pontive/server";

const { access_token } = await requestApproval({
  issuer, clientId: "agt_…", clientSecret, loginHint: "user_…",
  action: { type: "permission", resourceType: "invoice", permission: "invoice_pay" },
  resource: { type: "invoice", id: "res_inv42" },
  summary: "Pay invoice INV-0042, $2,500.00 to Globex",
  tokenResource: "https://api.acme.com",
});
```

An agent may ask in advance for the release of a user's provider token too,
with `action: { type: "connection", appId: "app_…", connection: "google" }`
and no `resource` or `details`: the exchange that releases the token spends
the approval.

## Provider tokens for agents

A user connected their Google, Slack or other account to your app. An agent
acting for that user, or your API's backend acting for the user whose token
it received (an MCP server serving Claude, say), gets the user's provider
token from your instance by token exchange (pontive-spec 62). An admin first
lists the caller among the connection's clients
(`pontive.apps.connections.clients.replace`), and on an agent the user's
delegation grant names the connection.

```ts
import { InteractionRequiredError, providerTokens } from "@pontive/server";

const tokens = providerTokens({ issuer, clientId: "agt_…", clientSecret }); // or the API backend's sa_…

const google = await tokens.get({
  subjectToken: delegatedToken, // the agent's delegated token, the user's token, or delegationId: "dlg_…"
  appId: "app_…",
  connection: "google",
  scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
  purpose: "Read Ann's calendar to prepare tomorrow's meeting", // recorded, and an approver's summary
});
// google.accessToken, google.expiresAt, google.scopes (what the token carries), google.connectedAccountId
```

- **The user must act.** `InteractionRequiredError` (`reason`:
  `account_not_connected`, `reconnect_required`,
  `insufficient_granted_scopes` with `missingScopes`, or `approval_required`
  with `approvalRequestId`): send the user to `interactionUri`, the hosted
  `/connect` page or `/approve`, then call `get` again. A denied or expired
  approval is `ApprovalDeniedError`; any other refusal `ProviderTokenError`
  (`status`, `code`).
- **Kept in memory** per client until 60 seconds before the token expires,
  and at most 5 minutes, so a revoked delegation or a disconnect is seen
  within that; concurrent gets for one user, app, connection and scopes make
  one request. A released token cannot be recalled: it works at the provider
  until it expires, and some providers' never do.
- **MCP tools.** A handler wrapped by `withToolScopes` that throws
  `InteractionRequiredError` has its link sent to a client that declared
  URL-mode elicitation, and runs once more when the client accepts;
  otherwise the call is answered with `interactionToolError(err)`, a tool
  error naming the link.

## Manage your instance

```ts
import { Pontive, NotFoundError } from "@pontive/server/management";

const pontive = new Pontive(); // PONTIVE_SECRET_KEY from the environment

const user = await pontive.users.create({ email: "ada@example.com", name: "Ada Lovelace" });
const org = await pontive.organizations.create({ name: "Analytical Engines", owners: [user.id!] });

for await (const u of pontive.users.list({ search: "ada" })) console.log(u.id, u.email); // across pages
const page = await pontive.users.list({ limit: 50 }); // or one page: page.data, page.hasNextPage(), page.nextPage()
```

- **Credentials.** `secretKey` (the instance's `pontive_sk_…` key, which names
  its instance and region), `token` (a string or a function), or `clientId` and
  `clientSecret` with `issuer` (a service account's, exchanged and cached). The
  region picks `https://api.{region}.pontive.com` and the `authz.` and `ingest.`
  hosts beside it; `managementUrl` overrides it. The constructor refuses a
  secret in a browser.
- **Shape.** Namespaces and methods follow the API's namespaces and operation
  ids: `pontive.users.listSessions`, `pontive.billing.invoices.getPdf`,
  `pontive.authn.passwordPolicy.update`. Bodies, parameters and results are the
  API's own JSON, typed (`import type { User } from "@pontive/server/management"`).
- **Retries.** A 429, a 5xx or a network failure is retried twice with backoff,
  honouring `Retry-After`, when the call is safe to repeat: any method but
  `POST`, or a `POST` that takes an idempotency key, which the client sets for
  you (`{ idempotencyKey }` in the options to choose it).
- **Errors.** A refusal throws `PontiveAPIError`, a subclass per status
  (`NotFoundError`, `ConflictError`, `RateLimitError`, …), with `code`,
  `details` and `requestId`. No answer at all is `PontiveConnectionError`.
  Actor limits' refusals have their own: `ActorLimitConflictError`,
  `ActorLimitQuotaReachedError`, `ActorLimitFromPlanError`,
  `ActorLimitNotAllowedError`, `ActorLimitNotEditableError`,
  `ActorLimitTargetInvalidError` and `ActorLimitMeasureUnsupportedError`; so
  does an install past an organization's installed-agent limit,
  `InstalledAgentLimitReachedError`, and a catalog import whose `effective_at`
  would leave a rate series unpriced, `EffectiveAtBeforeRatesError`.
- **Headers.** `await call.withResponse()` gives `{ data, response }`, for a
  header such as the `ETag` an `if_match` update needs.
- **Billing** is typed like the rest: `pontive.billing.customers.create({ name:
  "Acme" })` takes a `CreateCustomerRequest` and resolves to a `Customer`.

The client is generated from the management API's OpenAPI documents;
`src/management/generated` is not edited by hand.

### Catalog templates

Billing renders ready-made catalogs, such as `ai_credits_starter`: prepaid AI
credits over token meters, priced per model, with a free plan, a per-seat plan
and an agents add-on. Import one by reference: name the template, its version
and its parameters, and billing renders it and imports what it rendered, so the
document never passes through your code. `mode: "create_only"` adds what is new
and reports anything that exists with a difference as a conflict, so a template
never changes what you have.

```ts
for await (const t of pontive.billing.catalog.templates.list()) {
  console.log(t.key, t.version, t.parameters.map((p) => `${p.key}${p.required ? "" : ` = ${JSON.stringify(p.default_value)}`}`));
}

const template = { key: "ai_credits_starter", parameters: { key_prefix: "acme", currency: "EUR", seat_price: "25", providers: ["anthropic"] } };
const plan = await pontive.billing.catalog.import({ template, mode: "create_only" }); // a dry run of the latest version
// plan.template echoes the version billing rendered and every parameter, defaults resolved.
if (plan.conflicts.length === 0) {
  await pontive.billing.catalog.import({ template: { ...template, version: plan.template!.version }, mode: "create_only", dry_run: false });
}
```

An apply that is not a dry run must name `template.version`, so what the dry
run planned is what applies, whatever billing release comes between; the plan's
`template.version` is that version. A parameter left out takes its default.

Billing records every applied import of a template, and
`templates.listImports(key, params?)` lists them, newest first, each with the
parameters it was rendered with. To update to a newer version, apply it with
the newest record's parameters for your key prefix: defaults in place of your
own markup or credit price would reprice every model.

```ts
import type { CatalogTemplateImport } from "@pontive/server/management";

let previous: CatalogTemplateImport | undefined;
for await (const r of pontive.billing.catalog.templates.listImports("ai_credits_starter")) {
  if (r.key_prefix === "acme") {
    previous = r; // newest first
    break;
  }
}
const update = { key: "ai_credits_starter", parameters: previous!.parameters };
const dry = await pontive.billing.catalog.import({ template: update }); // mode apply, a dry run of the latest version
await pontive.billing.catalog.import({ template: { ...update, version: dry.template!.version }, dry_run: false });
```

`templates.getVersion(key, version)` reads one version's parameters, the latest
or an older one: a render or an import naming an older version takes that
version's parameters and refuses any other. A released version is never
removed, but applying an older one is no rollback: it only appends its prices
from `effective_at`, and models a newer version added stay.

`effective_at` is when changed rates start, now when left out. One that would
leave a rate series unpriced, for a template any `effective_at` before the first
of its version's month on a rate card priced earlier, is refused as
`EffectiveAtBeforeRatesError` (`422 effective_at_before_rates`), on a dry run
too. A future `effective_at` schedules the change: until then, a model new in
the version is priced at the rate card's default rate.

`templates.preview(key, body?)` still answers the document, headed by
`"template": { key, version, parameters }`, to read or edit before importing
it as `document`. An unknown template or version is `NotFoundError`
(`template_not_found`), and an invalid parameter `UnprocessableEntityError`
(`template_parameters_invalid`), with one `details` entry per parameter,
`template.parameters.<key>` on an import and `parameters.<key>` on a render.
The reads need `sys:billing:read`, the import `sys:billing:manage`. A catalog
rendered with a `key_prefix` is metered by `pontive.ai` with the same
`keyPrefix`.

### Installed agents

An organization can cap the agents installed in it, and billing can bill per
installed agent (pontive-spec 57 §6).

```ts
import { agentLimitReached, agentsQuantity, InstalledAgentLimitReachedError } from "@pontive/server/management";

// A subscription billed per installed research agent, at most 5.
const quantity = agentsQuantity({ definer: "instance", keys: ["research"] }, { max: 5 });
await pontive.billing.contracts.createEdit(contractId, { operations: [{ op: "add_subscription", subscription: { product_id, quantity } }] });

// The limits in force, each with its count: "4 of 10".
const { agent_limits, agent_limit_effective } = await pontive.organizations.getAgentLimits(org);
const full = agentLimitReached(agent_limit_effective, { definer: "instance", key: "research" }); // the limit an install would pass, or null

// The client's own cap, beside billing's.
await pontive.organizations.replaceAgentLimits(org, "manual", { limits: [{ agents: { definer: "organization" }, limit: 3 }] });

try {
  await pontive.organizations.createAgentInstallation(org, { agent_id });
} catch (err) {
  if (err instanceof InstalledAgentLimitReachedError) return `At most ${err.limit} ${err.agents?.definer} agents`;
  throw err;
}
```

- **The `agents` quantity mode.** A package's or contract's subscription in
  mode `agents` bills one unit per agent installed in the organization, on it
  or its resources, that its filter matches, raised to `min` and capped at
  `max`; it is never given a quantity. A filter names its `definer`,
  `instance`, `organization` or `any`, and with `instance` up to 20 agent
  `keys`. A Customer's access lists each capped filter in `agent_limits`.
- **Limits.** Each organization has two sources, `billing`, which Pontive
  billing writes from the Customer's `agent_limits` while billing is on, and
  `manual`, yours. Every entry of both is in force, as `agent_limit_effective`
  with its `count`. `agentFilterMatches` and `agentLimitReached` read them as
  identity does; `deleteAgentLimits` removes a source.
- **The refusal.** An install, an organization agent's creation or a resume
  past a limit is `409 installed_agent_limit_reached`, thrown as
  `InstalledAgentLimitReachedError` with the limit's `agents` filter and
  `limit`. An agent installed already is never refused, and lowering a limit
  removes none.

### The platform API

`PontivePlatform` calls `api.pontive.com`: your workspace, its projects,
instances, members, invitations, domains and webhooks, and each instance's
secret keys. It takes a **workspace secret key** (`pontive_wsk_…`, for CI,
Terraform and provisioning; made by a workspace owner or admin under
*Workspace → Settings → API keys*) or a **personal access token**
(`pontive_pat_…`, for your own scripts; *Account → Personal access tokens*).
Either reaches one workspace, with its role there.

```ts
import { PontivePlatform, Pontive } from "@pontive/server";

const platform = new PontivePlatform(); // PONTIVE_WORKSPACE_KEY or PONTIVE_ACCESS_TOKEN
const instance = await platform.instances.create({ project_id: "proj_…", environment: "sandbox", name: "preview-42" });
const key = await platform.instances.createSecretKey(instance.id!, { name: "ci", role: "developer" });
const pontive = new Pontive({ secretKey: key.value }); // that instance's management API
```

`platformUrl` / `PONTIVE_PLATFORM_URL` points it at another installation.
Creating or deleting a workspace, its ownership, its keys and personal access
tokens stay in the dashboard and are not in this client.

**Upgrading a project to b2b.** A `b2c` project is upgraded to `b2b` once,
never back, by a workspace owner or admin. `previewUpgrade` answers the new
charges in figures and a token valid 15 minutes; show them, then `upgrade` with
that token. Each refusal is a `ConflictError` of its own class:

```ts
import { OrganizationLimitExceededError, PreviewStaleError, TenancyModeB2BError } from "@pontive/server";

const preview = await platform.projects.previewUpgrade("proj_…");
// preview.charges: b2b_project a month, b2b_project_prorated for the rest of the
// billing period to b2b_project_prorated_until, b2b_project_recurring after.
try {
  await platform.projects.upgrade("proj_…", { token: preview.token });
} catch (err) {
  if (err instanceof PreviewStaleError) { /* the figures moved or the token expired: preview again */ }
  else if (err instanceof OrganizationLimitExceededError) { /* an instance is over the plan's organization cap: change plan first */ }
  else if (err instanceof TenancyModeB2BError) { /* already b2b */ }
  else throw err;
}
```

## Usage by token

In an API or MCP server, `fromToken` takes the principal the resource server
verified and fills who used and who pays, so usage splits per member, per
agent and per connected app with no extra code.

```ts
import { Pontive, CustomerUnresolvedError } from "@pontive/server";

const pontive = new Pontive(); // a secret key with the decision role

const usage = pontive.usage.fromToken(principal);
await usage.track({ transactionId: req.id, eventType: "llm_completion", properties: { model, input_tokens } });

const r = await pontive.entitlements.fromToken(principal).consume({ feature: "ai_credits", quantity: 12, transactionId: req.id });
if (r.reason === "actor_limit_reached") return agentOverLimit(r.limit); // r.limit: the actor limit that refused
if (!r.allowed) return new Response(r.reason, { status: 402 });

pontive.usage.fromToken(principal, { customerId: "cus_…" }); // pays whatever the token carries
```

- **Who used**, by the token: a user's token is the user, with
  `third_party_client_id` when a connected app holds it (its
  `third_party_client` claim, `principal.thirdPartyClient`, never `client_id`);
  an agent's own token is the agent and its `agent_instance`; a service
  account's own token is the service account; a delegated token is the agent
  on behalf of the user; a call a service account relayed is the user, via the
  service account. `usage.attribution` shows it.
- **Who pays:** the `customerId` you pass, whatever the token carries; else
  the token's organization's Customer. `check` and `consume` name the
  organization as `subject`, which billing resolves in the same call; `track`
  looks its Customer up (`GET /v1/entitlements/customer`) and caches it, since
  ingest takes `customer_id` only. With neither, `track`, `check` and
  `consume` reject with `CustomerUnresolvedError` (`customer_unresolved`); an
  organization with no Customer is the same refusal. The SDK never creates a
  Customer.
- **The key.** `fromToken` needs the `decision` role. A key with
  `usage_ingest` can only track for a Customer it names:
  `pontive.usage.track({ transactionId, customerId, eventType, properties })`.
- **Batched.** `track` queues the event; a batch goes at 500 events, at
  ingest's 1 MiB, or a second after its first event, and a `429` or `5xx` is
  retried with the same `transaction_id`s, honouring `Retry-After`. It resolves
  when ingest has taken the event (`{ status: "accepted" | "duplicate", id?,
  warnings }`) and rejects with `UsageEventRejectedError` for one it refused
  (`customer_not_found`, …). Not awaiting it is safe.
- **Shutdown.** `await pontive.usage.close()` on `SIGTERM` sends what is
  queued; `await pontive.usage.flush()` before a serverless handler returns.
- **Decisions.** `check` and `consume` carry the same attribution and
  Customer. `warnings` lists attribution Pontive dropped (`invalid_actor`); a
  `429 consume_busy` is retried after its `Retry-After`, with the same
  `transactionId`, which never consumes twice, and one still busy after the
  retries rejects with `ConsumeBusyError` (`retryAfter` in seconds).
- **Actor limits.** A limit on a member, an agent or connected apps
  denies with `reason: "actor_limit_reached"`, and the decision's `limit` is
  then typed as the actor limit that refused: `actor_limit_id`, `source`
  (`plan`, `manual` or `customer`), `target`, `counts`, `measure`,
  `allowance` and `used` before the request. Otherwise `limit` is the metered
  feature's. `actorLimitReached(decision)` and `meteredLimit(decision)` read
  either off any decision, `pontive.billing.entitlements.check`'s included.
  The vendor's limits are `pontive.billing.actorLimits`; an end customer's,
  with their `me` token, `pontive.me.billing.listActorLimits`,
  `setActorLimit` and `deleteActorLimit`.

## Paid calls: one decision

A paid call needs two answers: may this caller do it, and is it paid for.
`pontive.transactions` asks both in one request (`POST /v1/transactions/authorize`), with the
same `decision` key: authorization by the verified token, then the consume,
or for a call priced after it runs, a hold.

```ts
import { AuthorizationRefusedError, EntitlementRefusedError, Pontive } from "@pontive/server";

const pontive = new Pontive(); // a secret key with the decision role

const d = await pontive.transactions.requireAndConsume(principal, {
  permission: "invoice_pay",
  resource: { type: "invoice", id: invoiceId },
  feature: "ai_credits", quantity: 12,
  transactionId: req.get("Idempotency-Key")!, // one per call, stable across its retries
  call: { name: "POST /invoices/{id}/pay", arguments: { id: invoiceId, body: req.body } }, // digested, never sent
  approval: { summary: `Pay invoice ${invoiceId}`, details: req.body }, // details are digested here, never sent
});
// d.allowed is true here; a refusal throws

// A call priced after it runs: hold the worst case, then settle what it used.
const call = await pontive.transactions.requireAndHold(principal, {
  permission: "document_summarize",
  resource: { type: "document", id: docId },
  transactionId: req.get("Idempotency-Key")!,
  call: { name: "POST /documents/{id}/summarize", arguments: { id: docId } },
  lines: [{ feature: "llm_output_tokens", quantity: 4096 }],
});
try {
  const out = await summarize(docId);
  call.settle([{ feature: "llm_output_tokens", quantity: out.outputTokens }]); // off the response path
} catch (err) {
  call.release(); // records nothing
  throw err;
}
```

- **A refusal throws,** with the decision attached: `AuthorizationRefusedError`
  (`reason` `not_permitted`, with `refusedSide`, `delegation_inactive` or
  `outside_organization`), the approval errors (`ApprovalRequiredError` with
  its `approvalUrl`, `ApprovalDeniedError`, `ApprovalError`), and
  `EntitlementRefusedError` (`reason` and `limit`: the actor limit on
  `actor_limit_reached`, else the feature's). `consume_busy` is retried after
  its `Retry-After` until `deadline` (10 s), then thrown as `ConsumeBusyError`.
  `AuthorizationUnavailableError` and `EntitlementUnavailableError` are `503`s.
- **Scopes first.** `scopes` are tested against the token before anything is
  asked: one missing throws `InsufficientScopeError` and nothing is consumed
  or spent. **Always asked:** a permission in the token's claims is no local
  pass, so a revocation stops a paid call at once.
- **`transactionId` is required** and never generated (`TransactionIdRequiredError`):
  a retry repeats it, so a call never pays twice.
- **A replay is the same call, soon, and rarely.** `call` is required: the
  tool's name and its arguments, or the route's method and path template and
  its details. Its digest is sent as `call_digest`: `sha256:` and the hex
  SHA-256 of the RFC 8785 JSON of `{ "call", "arguments" }`, as
  `callDigest(call)` computes it, the same in every Pontive SDK. Billing
  replays a `transactionId` only for the same call, at most 3 times within 24
  hours of its first decision. A replay for another call throws
  `IdempotencyKeyReusedError`, one past those bounds
  `IdempotencyKeyExhaustedError`: both `422`, nothing is consumed or held, and
  the call must not run; send it again with a new key. The late writes below
  carry the same `call_digest`.
- **The hold's handle.** `settle(lines)` records the actual usage, which may
  exceed what was held; `release()` records nothing; only the first counts,
  and an unsettled hold expires at its held amounts. Both are sent in the
  background and retried until billing answers. When authorization refuses
  a hold, any hold a lost first attempt left for the same `transactionId` is
  released too. `await pontive.transactions.flush()` before a serverless handler
  returns, `close()` on `SIGTERM`; `onBackgroundError` hears what was given up.
- **When billing does not answer** after authorization allowed, each
  feature's `on_unavailable`, the last one a check, consume or hold answered
  for the same Customer, decides: `allow` on every feature lets the call go
  ahead (`entitlement_unavailable: true`, `entitlement: null`). Its usage is
  recorded once billing answers, by billing's record-only consume, which
  records without deciding, so a call that already ran is never refused: in
  `requireAndConsume` one under the call's `transactionId`, and for a hold one
  per line the handle settles, under `{transactionId}:{n}`, the id billing's
  settle gives the line. A write that did land under those ids is answered,
  not counted again, and once every line is recorded a hold that landed is
  released, so it never expires at its held amounts. A feature never seen, or
  `deny`, throws `EntitlementUnavailableError`. The values are kept in memory,
  per process.

Express, from `@pontive/server/resource-server/express`, holds a route to one
decision, as `requirePermission` holds it to a permission:

```ts
app.post("/invoices/:id/pay", express.json(), requireAndConsume(rs, {
  transactions: pontive.transactions,
  permission: "invoice_pay",
  resource: (req) => ({ type: "invoice", id: req.params.id }),
  feature: "ai_credits", quantity: 12,
  transactionId: (req) => req.get("Idempotency-Key"),
  summary: (req) => `Pay invoice ${req.params.id}`, details: (req) => req.body,
}), handler); // res.locals.decision
```

The route's call is named for you: the request's method and the route path
it matched, mount path first, as a template, `POST /invoices/{id}/pay`, with
its path parameters and its query, read as a form, as `{ "path", "query" }`.
So a replay of the `Idempotency-Key` with another invoice id is refused. To
bind the body too, give `call`; `requestCall(req)` is the default:

```ts
call: (req) => {
  const { name, arguments: args } = requestCall(req);
  return { name, arguments: { ...(args as object), body: req.body } };
},
```

A route matched by no path string, a `RegExp` or an array, needs `call`'s
`name`; without one the middleware passes `NoRouteTemplateError` to `next`.

It answers a refusal itself: `403 insufficient_permission`, the `403`
approval answer, `402 { "error": { "code": <reason>, "limit" } }`, `429
consume_busy`, `503`, `400 transaction_id_required`, and `422
idempotency_key_reused` or `idempotency_key_exhausted`. A call its caller can
fix is `400 { "error": { "code": "invalid_request", "message" } }`, the
message a `CallerError`'s saying what to change: a transaction id that is
not 1 to 128 printable ASCII characters, or details with a number outside a
double. A function of the options that throws is `400 invalid_request` too:
its `CallerError`'s message, or "The call could not be decided as sent.",
logged to `logger`. No answer carries an error's own text. `requireAndHold` takes
`lines` and settles what the handler puts in `res.locals.usage`, settles the
held lines when it succeeds without, and releases the hold when it fails.
`decisionErrorResponse(err)` is the same answer for a Web-standard handler.

An MCP server maps each paid tool beside its scopes (`@pontive/server/resource-server/mcp`):

```ts
const server = withToolScopes(new McpServer({ name: "acme", version: "1.0.0" }), rs, {
  transactions: pontive.transactions,
  tools: {
    pay_invoice: { permission: "invoice_pay", resource: (args) => ({ type: "invoice", id: String(args.id) }), feature: "ai_credits", quantity: 12 },
    summarize: {
      permission: "document_summarize", resource: (args) => ({ type: "document", id: String(args.id) }),
      lines: [{ feature: "llm_output_tokens", quantity: 4096 }],
      usage: (result) => [{ feature: "llm_output_tokens", quantity: (result as Summary).structuredContent.outputTokens }],
    },
  },
});
```

A `tools/call` is decided before the tool runs. Its call is the tool's name
and its arguments as sent, every member kept, even those the input schema
strips, so wrap the server before registering any tool. Its `transactionId`
is the map's `transactionId`, else the call's `idempotency_key` argument
(`IDEMPOTENCY_KEY_ARGUMENT`) when it is a string that is not empty, else
`{h}:{id}`: `h` the first 32 lowercase hex characters of the SHA-256 of the
`Mcp-Session-Id`, and `id` the call's JSON-RPC id, a string's value or a
number as sent, `sessionTransactionId(sessionId, requestId)`. The session id
is hashed whatever its length, since MCP bounds none and a transaction id
holds at most 128 characters: agentgateway's run to 228. Declare
`idempotency_key` in a paid tool's input schema, so a client can repeat a
call it lost the answer to without paying twice:

```ts
server.registerTool("pay_invoice", {
  description: "Pay an invoice",
  inputSchema: { id: z.string(), idempotency_key: z.string().optional().describe("Repeat it to retry this call without paying twice") },
}, handler);
```

A stateless server, as MCP 2026-07-28 is served, has no session id: there a
call with neither is not run, and answers a tool error asking for an
`idempotency_key`. A refusal is a tool error naming the reason ("limit
reached for this agent (496 of 500 ai_credits)"), never the explanation; a
key billing will not replay says the call was not run and needs a new key;
an approval is asked by URL-mode elicitation. A held tool is settled from
`usage`, or at its held lines, and released on a tool error.

## Metered LLM calls

`pontive.ai` meters the OpenAI and Anthropic APIs at the HTTP transport: a
`fetch` that the OpenAI and Anthropic SDKs, and the Vercel AI SDK, each take.
Before each call it holds the call's worst case on the paying Customer, the
token's actor limits included, and refuses what cannot be paid before the
provider is called. After it, the usage the provider reports, streamed or
not, settles the hold off the response path.

```ts
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { MeteredCallRefusedError } from "@pontive/server/ai";

const ai = pontive.ai.fromToken(principal); // per request; or pontive.ai.forCustomer("cus_…", { actor })
const anthropic = new Anthropic({ fetch: ai.fetch({ preset: "ai_credits_starter" }) });
const openai = new OpenAI({ fetch: ai.fetch({ feature: { input: "llm_input_tokens", output: "llm_output_tokens" } }) });

try {
  const message = await anthropic.messages.create({ model, max_tokens: 1024, messages });
} catch (err) {
  const refused = MeteredCallRefusedError.from(err); // the SDK wraps it in its APIConnectionError
  if (refused) return outOfCredits(refused.reason, refused.limit); // the provider was never called
  throw err;
}

// Vercel AI SDK: the same fetch
const gpt = createOpenAI({ fetch: ai.fetch({ preset: "ai_credits_starter" }) })(modelId);
```

- **What is metered.** `POST` to `/chat/completions`, `/responses`,
  `/embeddings` and `/messages` under any base URL, so gateways and Azure
  OpenAI too. Anything else passes through. A request on those paths it
  cannot read is sent unmetered with a warning, or refused with
  `UnmeteredCallError` under `strict: true`.
- **Features.** `preset: "ai_credits_starter"` is the starter template's
  `llm_input_tokens`, `llm_cached_input_tokens`, `llm_cache_write_tokens` and
  `llm_output_tokens`. `feature` is one key for every token type, or a key per
  type: `input`, `output`, `cachedInput`, `cacheWrite`, and `requests` for a
  per-call count such as `ai_requests`. A cached or cache-write type with no
  key is billed as input. A catalog rendered with the template's `key_prefix`
  takes `keyPrefix`: it goes before the preset's keys and the `llm_call` event
  type as billing renders them, `acme` or `acme_` giving `acme_llm_call`;
  keys given in `feature` are used as given.
- **The hold.** Input at an estimate, UTF-8 bytes ÷ 3 plus 1,600 tokens per
  image or file, and output at the request's maximum, or
  `defaultMaxOutputTokens` (4,096) when an OpenAI request sets none. Near a
  limit, or refused for an amount, the input is counted by the provider's free
  count endpoint (Anthropic's `count_tokens`, OpenAI's `input_tokens`) and held
  again exactly. `countTokens: "always"` counts first; `"never"` never does.
  The hold is the only call made before the provider's.
- **After the call.** The settle and, on a non-2xx answer or a network
  failure, the release are sent in the background, and never delay the answer
  or its first byte. A stream is handed back untouched, apart from
  `stream_options.include_usage` set on an OpenAI Chat Completions stream that
  did not set it. A stream that stops early settles the usage reported so far,
  or the estimate and the deltas received, marked `estimated`. A provider SDK's
  retry is a new hold under the call's `transactionId`; a refused call's
  retries get the same error without asking billing again.
- **One event per call** carries `call: true`, which the template's
  `llm_calls` meter counts: hold line 1, so an expired hold records it once,
  and at settle the line of line 1's feature, which billing records over
  line 1, else the first line above zero. A call that recorded no tokens is
  released, not settled.
- **`transactionId`** is generated per call unless given; a string names the
  first call, then `{id}.2`, `{id}.3`. `holdTtl`, `properties`, `countMargin`
  (0.5), `estimateDivisor` and `estimatePartTokens` are options too.
- **When billing does not answer,** each feature's last `on_unavailable`
  decides, as for decisions: `allow` on every line sends the call, and once
  billing answers its usage is recorded by billing's record-only consume, one
  per line under the settle's own id, `{transactionId}:{n}`, then a hold
  whose answer was lost is released, so it is never charged at its estimate;
  otherwise the billing error is thrown.
- **Shutdown.** `await pontive.ai.flush()` before a serverless handler
  returns, `close()` on `SIGTERM`; it shares `pontive.transactions`' queue.
  `onSettleError` hears what was given up: an unsettled hold expires at its
  held amounts.

## Using Pontive with a coding agent

Copy this block into your app's `AGENTS.md` (read by Codex, Cursor, Lovable, Claude Code and others).

<!-- BEGIN:pontive-agents -->
### Using Pontive

This app uses [Pontive](https://www.pontive.com) for sign-in, sessions, organizations, roles and permissions.

- **Docs:** https://www.pontive.com/docs. Add `.md` to any page for Markdown; the index for agents is https://www.pontive.com/llms.txt. Read the page before writing Pontive code, and do not invent options, routes or claims it does not show.
- **MCP servers:** the docs, no sign-in: `https://www.pontive.com/docs/mcp`. Configuring the instance (apps, APIs, roles, organizations, users), with OAuth or a secret key: `https://mcp.pontive.com/mcp`.
- **Skills and plugins:** `npx skills add pontivehq/skills`, or the plugins at https://github.com/pontivehq/skills.
- **Packages:** `@pontive/nextjs` (Next.js), `@pontive/react` (React SPA), `@pontive/vue` (Vue), `@pontive/nuxt` (Nuxt), `@pontive/tanstack-start` (TanStack Start), `@pontive/react-router` (React Router), `@pontive/server` (Node servers, APIs and MCP servers: `/resource-server`, `/authorization`; the management API client `new Pontive()`), `@pontive/pontkit-loader` (the Vite dev proxy), `@pontive/oidc-client` (the browser client); Python servers: `pontive` on PyPI (`pip install "pontive[fastapi]"`, or `[flask]`, `[django]`, `[mcp]`; the management API client `pontive.Pontive()`); Go servers: `github.com/pontivehq/pontive-go` (the management API client in `/management`). Never install or pin `@pontive/pontkit-core`. CLI: `npx pontive@latest` (`init`, `claim`, `status`, `migrate`).
- **Rules:**
  - Secret keys (`pontive_sk_…`), client secrets and session secrets live only in server-side environment variables: never in browser code, a `NEXT_PUBLIC_` or `VITE_` variable, a log or a committed file. The app id (`app_…`) and auth domain are public.
  - Build against a sandbox instance (`…-<instance>.auth.<region>.pontive.dev`), never production.
  - An API accepts only access tokens issued for it: check `typ` `at+jwt`, `iss`, `aud` (the API's identifier) and the scope.
  - `roles` and `permissions` are arrays; check the permission you need. Tenant data keys on `org_id`, never `sub`.
  - A delegated token (`act` claim) is an agent acting for the user: never act on `sub` alone.
<!-- END:pontive-agents -->
