# The management API client

`Pontive`, from `@pontive/server` (or `@pontive/server/management`), calls
Pontive's management API from your server: users, organizations, roles, apps,
service accounts, agents, webhooks, audit logs, billing and the rest of an
instance, plus the authorization (`authz.{region}`) and usage ingestion
(`ingest.{region}`) hosts. It has one method per API operation, generated from
the API's OpenAPI documents, so it covers every route the
[API reference](/docs/api-reference) lists.

```ts
import { Pontive } from "@pontive/server";

const pontive = new Pontive(); // PONTIVE_SECRET_KEY from the environment

const user = await pontive.users.create({ email: "ada@example.com", name: "Ada Lovelace" });
const org = await pontive.organizations.create({ name: "Analytical Engines", owners: [user.id!] });
```

Server-side only: the constructor refuses a secret key or client secret in a
browser.

## Credentials

| Pass | For |
| --- | --- |
| `secretKey` (or `PONTIVE_SECRET_KEY`) | Your backend. The instance's `pontive_sk_…` key names its instance and its region, so nothing else is needed. |
| `clientId`, `clientSecret`, `issuer` | A service account. The client exchanges its credentials at the issuer for a management token (`client_credentials`, the management API's audience) and reuses it until a minute before it expires; a token the API refuses is exchanged again once. |
| `token` | A token you manage: a string, or a function returning one (sync or async). A user's me token for `pontive.me`, with `issuer`. |

Every option falls back to its environment variable: `PONTIVE_SECRET_KEY`,
`PONTIVE_ISSUER`, `PONTIVE_INSTANCE_ID`, `PONTIVE_MANAGEMENT_URL` and
`PONTIVE_REGION`.

## Hosts

The region (from the secret key, `region`, `PONTIVE_REGION` or the issuer's
host) picks `https://api.{region}.pontive.com`, and the `authz.` and `ingest.`
hosts beside it. `pontive.me` (the signed-in user's own routes) goes to the
issuer's auth domain. Override any of them for a proxy:

```ts
new Pontive({
  secretKey,
  managementUrl: "https://pontive-proxy.internal", // the authz. and ingest. hosts follow its api. label
  authzUrl: "https://pdp.internal",
});
```

The platform API (`api.pontive.com`: workspaces, projects, instances) has its
own client, `PontivePlatform`: see [the platform API](https://www.pontive.com/docs/sdk/platform-api).

## Namespaces and methods

Namespaces follow the API: `pontive.users`, `pontive.organizations`,
`pontive.apps`, `pontive.serviceAccounts`, `pontive.agents`,
`pontive.authn.passwordPolicy`, `pontive.authz.roles`,
`pontive.billing.invoices`, `pontive.webhooks`, `pontive.logs`, `pontive.me`, and
so on. Method names are the operation ids with the namespace's noun dropped:
`ListUsers` is `pontive.users.list`, `ListUserSessions` is
`pontive.users.listSessions`, `GetInvoicePdf` is
`pontive.billing.invoices.getPdf`. Path values come first, then the body, then
the query and header parameters as one object, then the options:

```ts
await pontive.users.get("user_…");                                  // an id, or a username
await pontive.users.update("user_…", { name: "Ada" });
await pontive.organizations.listMembers("org_…", { roles: ["admin"] });
await pontive.authn.passwordPolicy.update({ min_length: 12 }, { if_match: etag });
```

Bodies, parameters and results are the API's own JSON, in `snake_case`, typed:

```ts
import type { User, Organization } from "@pontive/server/management";
```

Billing is typed like the rest: `pontive.billing.invoices.get(id)` resolves to
an `Invoice`, and `pontive.billing.customers.create` takes a
`CreateCustomerRequest`.

A field the API may answer null is typed `T | null`. In a request body, a field
is `T | null` only where null clears something, as on an update: a key left out
keeps what the API has and `null` sends null, which clears it. Any other
optional field is a key you set or leave out:

```ts
await pontive.agents.update("agt_…", { jwks_uri: null });          // clears it
await pontive.billing.actorLimits.update("alim_…", { warn_at: [50, 80] });
```

## Lists

A list method's result is awaited for one page, or iterated with `for await`
for every item, the next pages fetched as it goes:

```ts
for await (const user of pontive.users.list({ search: "ada" })) {
  console.log(user.id, user.email);
}

const page = await pontive.users.list({ limit: 50 });
page.data;          // this page's users
page.body;          // the response, with its pagination
page.hasNextPage();
await page.nextPage();
```

Lists that page by number (`page`, `limit`) and the streams that page by cursor
(audit and request logs, webhook events, billing events) work the same way.

## Retries and idempotency

A call is retried twice, with backoff from half a second and honouring
`Retry-After`, after a `429`, a `408`, a `5xx` or a network failure, when it is
safe to repeat: any method but `POST`, or a `POST` that takes an
`X-Idempotency-Key`. For those the client sends a random key, the same on each
retry, so a create is never done twice; pass your own to make a call safe to
repeat across processes. A `429` is retried whatever the method, since the API
did not run it.

```ts
await pontive.billing.customers.create({ name: "Acme" }, { idempotencyKey: `customer-${accountId}` });
await pontive.users.get(id, { maxRetries: 0, timeout: 5_000 });
```

`maxRetries` and `timeout` (milliseconds per attempt, default 60 seconds) are
also constructor options; `signal` aborts a call.

## Errors

A refusal throws a `PontiveAPIError` with the API's error envelope: `status`,
`code` (`seat_limit_reached`, `permission_denied`, …), `type`, `param`,
`details` and `requestId` (quote it to support). Each status has a subclass:
`BadRequestError`, `AuthenticationError`, `PermissionDeniedError`,
`NotFoundError`, `ConflictError`, `PreconditionFailedError`,
`UnprocessableEntityError`, `RateLimitError` and `InternalServerError`. A call
that got no answer throws `PontiveConnectionError`.

Some codes have a class of their own beneath their status's. The actor-limit
refusals of `pontive.billing.actorLimits` and `pontive.me.billing`'s
`setActorLimit` and `deleteActorLimit`:

| Class | Status | `code` |
| --- | --- | --- |
| `ActorLimitConflictError` | 409 | `actor_limit_conflict`: one already exists in the source for the target, `counts` and measure |
| `ActorLimitQuotaReachedError` | 409 | `actor_limit_quota_reached`: the Customer's 100 in a source, or the instance's `limits.actor_limits` |
| `ActorLimitFromPlanError` | 409 | `actor_limit_from_plan`: a plan limit changes by a contract edit or in billing settings |
| `ActorLimitNotAllowedError` | 403 | `actor_limit_not_allowed`: the package's `self_service.actor_limits` is off; a delete still works |
| `ActorLimitNotEditableError` | 403 | `actor_limit_not_editable`: only the source that set a limit changes it |
| `ActorLimitTargetInvalidError` | 422 | `actor_limit_target_invalid`: a target the source does not take; `param` names the field |
| `ActorLimitMeasureUnsupportedError` | 422 | `actor_limit_measure_unsupported`: a measure an actor limit cannot count |

`EffectiveAtBeforeRatesError`, an `UnprocessableEntityError`, is `422
effective_at_before_rates`, `param` `effective_at`: a catalog import whose
`effective_at` would leave a rate series unpriced. Its message names the
earliest `effective_at` that leaves no gap.

`InstalledAgentLimitReachedError`, a `ConflictError`, is `409
installed_agent_limit_reached`: an install, an organization agent's creation or
a resume would pass one of the organization's installed-agent limits. Its
`agents` is the limit's filter and `limit` its cap, read from `details`.

`ConsumeBusyError`, a `RateLimitError`, is a `429 consume_busy` still busy
after the retries. A `RateLimitError`'s `retryAfter` is the seconds its
`Retry-After` asked for.

```ts
import { ConflictError, NotFoundError } from "@pontive/server/management";

try {
  await pontive.organizations.createMember(org, { user_id, roles: ["admin"] });
} catch (err) {
  if (err instanceof ConflictError) return; // already a member
  throw err;
}
```

## Catalog templates

`pontive.billing.catalog.templates` reads the catalogs billing renders, such as
`ai_credits_starter`:

- `list(params?)`, paged, answers each `CatalogTemplate` at its latest
  version, with its `parameters` and `versions`;
- `getVersion(template, version)` answers a `CatalogTemplateVersion`, one
  version's `parameters`, the latest or an older one;
- `listImports(template, params?)`, paged, answers billing's record of the
  template's applied imports, newest first, each a `CatalogTemplateImport`
  with its `version`, `parameters`, `key_prefix`, `mode`, `source`,
  `effective_at`, `created_at` and `actor`;
- `render(template, body?)` answers `{ document }`, a `billing-catalog/v1`
  document headed by `"template": { key, version, parameters }`.

`pontive.billing.catalog.import` takes exactly one of `document` and
`template: { key, version?, parameters }`. By reference, billing renders the
template and imports what it rendered, so the document never passes through
your code. Dry run first, which is the default, then apply with the version the
plan's `template` echoes: an apply that is not a dry run must name it.

```ts
const template = { key: "ai_credits_starter", parameters: { key_prefix: "acme", currency: "EUR" } }; // each left out takes its default
const plan = await pontive.billing.catalog.import({ template, mode: "create_only" }); // the latest version
if (plan.conflicts.length === 0) {
  await pontive.billing.catalog.import({ template: { ...template, version: plan.template!.version }, mode: "create_only", dry_run: false });
}
```

To update to a newer version, apply it with the parameters of the newest
import under your key prefix, so your markup or credit price stays yours:

```ts
let previous: CatalogTemplateImport | undefined;
for await (const r of pontive.billing.catalog.templates.listImports("ai_credits_starter")) {
  if (r.key_prefix === "acme") {
    previous = r;
    break;
  }
}
const update = { key: "ai_credits_starter", parameters: previous!.parameters };
const dry = await pontive.billing.catalog.import({ template: update }); // mode apply
await pontive.billing.catalog.import({ template: { ...update, version: dry.template!.version }, dry_run: false });
```

Applying an older version is no rollback: it only appends its prices from
`effective_at`, and models a newer version added stay. A future `effective_at`
schedules the change, and until then a model new in the version is priced at
the rate card's default rate. An `effective_at` that would leave a rate series
unpriced, for a template any before the first of its version's month on a rate
card priced earlier, is `EffectiveAtBeforeRatesError`, on a dry run too.

`template_not_found` is a `404`, `template_parameters_invalid` a `422` with
one `details` entry per parameter, `template.parameters.<key>` on an import and
`parameters.<key>` on a render. The reads need `sys:billing:read` and write
nothing; the import needs `sys:billing:manage`.

## Installed agents

`pontive.organizations.getAgentLimits(org)` answers an organization's
installed-agent limits by source, `agent_limits.billing` and
`agent_limits.manual`, and those in force with each one's `count`,
`agent_limit_effective`; every organization read carries both too.
`replaceAgentLimits(org, source, { limits })` replaces a source's, and
`deleteAgentLimits(org, source)` removes them; while billing is on, the
`billing` source is billing's to write. A subscription in quantity mode
`agents` bills per installed agent its filter matches, and its `max` becomes
the Customer's `agent_limits`, which billing writes to the organization.

```ts
import { agentLimitReached, agentsQuantity } from "@pontive/server/management";

const quantity = agentsQuantity({ definer: "instance", keys: ["research"] }, { min: 1, max: 5 });
// { mode: "agents", agents: { definer: "instance", keys: ["research"] }, min: "1", max: "5" }

const { agent_limit_effective } = await pontive.organizations.getAgentLimits(org);
const full = agentLimitReached(agent_limit_effective, { definer: "instance", key: "research" });
```

| Helper | What it does |
| --- | --- |
| `agentsQuantity(agents, { min?, max? })` | a subscription's `quantity` in mode `agents`, for a package or a contract |
| `agentFilterMatches(filter, agent)` | whether a filter counts the agent, by its `definer` and `key`, as identity counts it |
| `agentLimitReached(effective, agent)` | the limit in force an install of the agent would pass, or null |

The types `AgentDefiner`, `AgentFilter`, `AgentRef`, `AgentsQuantityInput` and
`QuantityMode` name what the generated types leave as strings.

## Usage and entitlements by token

`pontive.usage` sends usage events, batched; `fromToken` fills who used and
who pays from the principal a resource server verified, and
`pontive.entitlements.fromToken` makes checks and consumes the same way.

```ts
// A secret key with the usage_ingest role: you name the Customer
pontive.usage.track({ transactionId: req.id, customerId: "cus_…", eventType: "llm_completion", properties: { model } });

// A secret key with the decision role: the Customer and who used come from the token
await pontive.usage.fromToken(principal).track({ transactionId: req.id, eventType: "llm_completion", properties: { model } });
const r = await pontive.entitlements.fromToken(principal).consume({ feature: "ai_credits", quantity: 12, transactionId: req.id });
if (r.reason === "actor_limit_reached") return agentOverLimit(r.limit); // the actor limit that refused

await pontive.usage.close(); // on SIGTERM: sends what is queued
```

| Token | `actor` | `on_behalf_of` | `third_party_client_id` | `via` |
| --- | --- | --- | --- | --- |
| A user's, first-party app | the user | | | |
| A user's, third-party client | the user | | `thirdPartyClient.id` | |
| An agent's own | the agent, with `agent_instance` | | | |
| Delegated to an agent | the agent, with `act.agent_instance` | the user | | |
| Relayed by a service account | the user | | `thirdPartyClient.id` | the service account |
| A service account's own | the service account | | | |

A subject or actor outside the table is sent unattributed. The Customer is
the `customerId` you pass (`fromToken(principal, { customerId })`), whatever
the token carries; else the token's organization's: `check` and `consume`
name it as `subject`, which billing resolves in the same call, and `track`
looks it up with `GET /v1/entitlements/customer` and caches it; else the call
rejects with `CustomerUnresolvedError`, as it does for an organization with no
Customer.

A batch goes at 500 events, at 1 MiB or a second after its first event; a
`429` or `5xx` is retried with the same `transaction_id`s. `track` resolves
when ingest has taken the event and rejects with `UsageEventRejectedError`
for one it refused; not awaiting it is safe. `flush()` sends the queue now,
for a serverless handler to await before it returns. A `429 consume_busy` is
retried after its `Retry-After`; one still busy after the retries rejects with
`ConsumeBusyError`, to retry later with the same `transactionId`.

A denial is `allowed: false` with a `reason`, never an error. `check` and
`consume` answer an `EntitlementCheck` and an `EntitlementConsumption`, whose
`limit` is typed by the `reason`: on `actor_limit_reached` it is the actor
limit that refused, `{ actor_limit_id, source, target, counts, measure,
allowance, used }`,
the first in the order plan, manual, customer, with `used` its target's usage
before the request; otherwise the metered feature's limit, or null.
`actorLimitReached(decision)` and `meteredLimit(decision)` read the same off
any decision, `pontive.billing.entitlements`' and the end user's
`pontive.me.billing.checkEntitlement` included.

## Transactions

`pontive.transactions` authorizes a paid call in one request (`POST /v1/transactions/authorize`,
pontive-spec 56): authorization by the verified token, then the consume, or a
hold for a call priced after it runs. The answer is the call's decision. `authorize` is the route as it is;
`requireAndConsume` and `requireAndHold` throw on a refusal and do the rest.

```ts
const d = await pontive.transactions.requireAndConsume(principal, {
  permission: "invoice_pay",
  resource: { type: "invoice", id: invoiceId },
  feature: "ai_credits", quantity: 12,
  transactionId: req.get("Idempotency-Key")!,
  call: { name: "POST /invoices/{id}/pay", arguments: { id: invoiceId } }, // sent as call_digest
});

const call = await pontive.transactions.requireAndHold(principal, {
  permission: "document_summarize",
  resource: { type: "document", id: docId },
  transactionId: req.get("Idempotency-Key")!,
  call: { name: "summarize", arguments: toolArgs },
  lines: [{ feature: "llm_output_tokens", quantity: 4096, estimated: true }],
  holdTtl: 120,
});
call.settle([{ feature: "llm_output_tokens", quantity: 812 }]); // or call.release()

await pontive.transactions.close(); // on SIGTERM: sends the settles and releases queued
```

| Thrown | When |
| --- | --- |
| `InsufficientScopeError` | a scope in `scopes` the token lacks; tested first, nothing is asked |
| `TransactionIdRequiredError` | no `transactionId`; nothing is asked |
| `IdempotencyKeyReusedError` | `422 idempotency_key_reused`: the `transactionId` was first decided for another call, or another Customer |
| `IdempotencyKeyExhaustedError` | `422 idempotency_key_exhausted`: the `transactionId` was replayed 3 times already, or its first decision is 24 hours old |
| `AuthorizationRefusedError` | `refused_by: authorization`: `reason` and `refusedSide` |
| `ApprovalRequiredError`, `ApprovalDeniedError`, `ApprovalError` | `refused_by: approval` |
| `EntitlementRefusedError` | `refused_by: entitlement`: `reason` and `limit` |
| `ConsumeBusyError` | `consume_busy` left after retrying to `deadline`, 10 s by default |
| `AuthorizationUnavailableError` | identity did not answer: authorization fails closed |
| `EntitlementUnavailableError` | billing did not answer, and a feature's last `on_unavailable` for the Customer was not `allow` |

`call`, required, is what the decision pays for: a tool's name and its
arguments as sent, or a route's method and path template, `POST
/invoices/{id}/pay`, and its details. Every decision sends its digest as
`call_digest`, `callDigest(call)`: `sha256:` and the hex SHA-256 of the RFC
8785 JSON of `{ "call", "arguments" }`, the same in every Pontive SDK and in
Pontive Tollgate. A replay of a `transactionId` must be the same call, and
billing answers it at most 3 times within 24 hours (pontive-spec 56 §5.5).
`routeCall(method, template, target)` gives a route's default call, its path
parameters and query as `{ "path", "query" }`. A token verified by the
resource server also sends the API it was verified for as `audience`.

Each refusal carries its `decision`. The settle, the release, the release
by `transaction_id` after a refusal by authorization, and usage owed while
billing was down are sent in the background and retried until billing
answers; `flush()` waits for them, and `onBackgroundError` hears what was
given up. The key needs the `decision` role.

Usage owed while billing was down is recorded by billing's record-only
consume, `record_only: true` on `POST /v1/entitlements/consume`, which records
without deciding, needs only `sys:meter:ingest` and is idempotent on its
`transaction_id`. Each carries the decision's `call_digest`.
`requireAndConsume` sends one under the call's `transactionId`; a held call's settle sends one per line above zero under
`{transactionId}:{n}`, n the place in the hold of the line billing's settle
would record it over. Those are the ids a consume or a settle that did land
recorded, so the usage is recorded once. Once every line is recorded, a hold
whose answer was lost is released by `transactionId`, so it never expires at
its held amounts, its estimates and its call marker; a line billing refuses
leaves the hold to expire instead, the backstop. `onBackgroundError` hears a
refusal with `kind: "record_only"`.

## Metered LLM calls

`pontive.ai` is a `fetch` for the OpenAI and Anthropic SDKs, and the Vercel
AI SDK, that holds each call on `billing.entitlements.holds` before the
provider is called and settles the usage it reports after (pontive-spec 57
§7.3). Bind it per request, from the verified token or a Customer you name:

```ts
import { MeteredCallRefusedError } from "@pontive/server/ai";

const fetch = pontive.ai.fromToken(principal).fetch({ preset: "ai_credits_starter" });
const anthropic = new Anthropic({ fetch });
// or: pontive.ai.forCustomer("cus_…", { actor: { type: "agent", id: "agt_…" } }).fetch({ feature: "ai_tokens" })

await pontive.ai.close(); // on SIGTERM: sends the settles and releases queued
```

| Thrown from the `fetch` | When |
| --- | --- |
| `MeteredCallRefusedError` | the hold was refused: `reason`, `limit`, `feature`, `warnings` and the hold's `decision`. A provider SDK wraps it in its `APIConnectionError`: `MeteredCallRefusedError.from(err)` finds it |
| `UnmeteredCallError` | `strict: true`, and a request on a metered path the client cannot read |
| `CustomerUnresolvedError` | no Customer pays: the token has no organization and no `customerId` was given |
| `PontiveAPIError`, `PontiveConnectionError` | billing did not answer, and a feature's last `on_unavailable` for the Customer was not `allow` |

The hold is the only call made before the provider's; the provider's count
endpoint is added only near a limit or after a refusal for an amount. The
settle and the release share the decisions' background queue. A call sent
while billing did not answer is recorded as decisions record it, by one
record-only consume per settle line under `{transactionId}:{n}`, then the
release of any hold its lost answer left. The key needs
the `decision` role, as decisions do.

## Response headers

`withResponse()` gives the body and the `Response`, for a header such as the
`ETag` an update with `If-Match` needs:

```ts
const { data: policy, response } = await pontive.authn.passwordPolicy.get().withResponse();
await pontive.authn.passwordPolicy.update(
  { min_length: (policy.min_length ?? 8) + 2 },
  { if_match: response.headers.get("etag")! },
); // a PreconditionFailedError when the policy changed since it was read
```
