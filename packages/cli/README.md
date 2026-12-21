# pontive

The Pontive CLI. It adds Pontive sign-in to an app, and when you have no
Pontive account yet it creates an **unclaimed development instance** for it:
everything the app needs to run on your machine, plus a link to claim the
instance into your workspace whenever you sign up.

```sh
npx pontive@latest init
```

Node.js 20.16 or later, or 22.3 or later. Nothing to install first.

## Commands

| Command | Does |
| --- | --- |
| `pontive init` | Detects the framework, installs what its quick-start guide installs, writes the guide's files (the ones the dashboard shows), and creates an unclaimed development instance, or uses the instance of your app's or API's other folder. |
| `pontive claim` | Mints a claim link, opens it in your browser, and waits up to 5 minutes for the claim. |
| `pontive status` | The instance, its region, when it is deleted unless claimed (or that it is claimed), and which `PONTIVE_*` variables are set. Names only, never values. |
| `pontive init --reset` | Creates a new unclaimed instance and points `.env.local` at it, after asking (or with `--yes`). Takes `--tenancy-mode` as `init` does. |
| `pontive migrate` | Moves users, passwords, TOTP, social sign-ins and organizations from Auth0, Clerk, Supabase, Firebase or Cognito into an instance. See [Migrating users](#migrating-users-pontive-migrate). |

`pontive <command> --help` lists each command's options.

### `pontive init`

`init` writes a guide of [`@pontive/quickstarts`](https://github.com/pontivehq/quickstarts),
byte for byte the files the dashboard's quick start and the docs show, in any
language:

| Framework | Detected by | Guide (`--framework`) | API guide (`--api`) |
| --- | --- | --- | --- |
| Next.js | `next` | `nextjs` | |
| React on Vite | `vite` and `react` | `react` | |
| Vue on Vite | `vite` and `vue` | `vue` | |
| Nuxt | `nuxt` | `nuxt` | |
| TanStack Start | `@tanstack/react-start` | `tanstack-start` | |
| React Router (framework mode) | `@react-router/dev` | `react-router` | |
| Express | `express`, or a `package.json` with no dependencies | `express` | `express-api` |
| FastAPI | `fastapi` in `requirements.txt`, `pyproject.toml`, `Pipfile` or `setup.*`, or installed in `.venv` | `fastapi` | `fastapi-api` |
| Flask | `flask`, the same way | `flask` | `flask-api` |
| Django | `manage.py`, or `django` the same way | `django` | `django-api` |
| Go | `go.mod` | `go` | `go-api` |

It installs what the guide installs, with the project's own installer: npm,
pnpm, yarn or bun (from the lockfile); `uv add` or `poetry add` (from theirs);
pip only into the project's virtual environment (`.venv`, `venv` or
`VIRTUAL_ENV`), and otherwise it prints the guide's `pip install` for you to
run; `go get`. `--skip-install` installs nothing.

Then the guide's files:

- **A file the guide creates** is written when it isn't there; one of yours
  with that name is left as it is and reported.
- **A file the guide edits** (Next.js's layout, Vite's config, Django's
  settings) is changed when the framework's starter is still there to change;
  otherwise the step is reported for you to do by hand.
- **A file the guide replaces** (the starter's home page) is replaced only
  when you agree: `init` asks in a terminal, and an agent passes `--yes`.

A Next.js app under `src/` gets the files under `src/`. A Python app or a bare
virtual environment that doesn't say its framework needs `--framework`.

**An app and its API in two folders** share one instance. Run `init` in the
first, then in the second with `--instance` naming the first:

```sh
cd notes-api && npx pontive@latest init --framework fastapi --api
cd ../notes-web && npx pontive@latest init --calls-api fastapi --instance ../notes-api
```

The API's guide registers the API on the instance (*Notes API*, `api://notes`,
`read` and `write`, open to every app of the instance) and writes its
identifier to `PONTIVE_API_IDENTIFIER`. The app's guide (`--calls-api` and the
API's framework) signs in for that API and calls it on `API_URL` (a Nuxt
app on `NUXT_API_URL`). The folder
that joins gets its own app on the instance, with a new client secret for a
web app, and none of the instance's secret key or claim token: those stay
with the first folder, which claims it. Either folder can go first. A parent
folder's `.pontive/` is found without `--instance`.

Then the instance. Signed out (`pontive login` is not available yet, so always
for now), `init` calls `POST https://api.pontive.com/v1/unclaimed-instances`
and writes:

- **`.env.local`** (`.env` in a Nuxt app, the only env file Nuxt loads, and in
  a React Router app, whose template ignores it):
  `PONTIVE_ISSUER`, `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET` (web apps),
  `PONTIVE_SESSION_SECRET` (generated on your machine), `PONTIVE_SECRET_KEY`,
  `PONTIVE_INSTANCE_ID`, and `PONTIVE_API_IDENTIFIER` and `API_URL` (Nuxt's
  `NUXT_API_URL`) where the guide uses them (an API's folder has no app's
  variables). Appended: a line already there is never overwritten.
- **`.pontive/keyless.json`**: the instance, its issuer and app, its region,
  its expiry and the **claim token**, which is the instance's ownership. Keep
  it private.
- **`.gitignore`**: `.env.local` (`.env` for Nuxt and React Router) and `.pontive/`.

The secrets come back encrypted to a P-256 key the CLI generates for the call
and keeps only in memory, so they never travel in a response body anything in
between could keep. The files are written by `@pontive/server/keyless`,
the same code @pontive/server uses in keyless mode, under the same lock
(`.pontive/keyless.lock`), so the two never create two instances. An instance already in `.pontive/keyless.json`, or already
configured in `.env.local`, is used rather than replaced.

| Option | |
| --- | --- |
| `--region <us\|eu\|au>` | Where the instance lives, for good. Default `PONTIVE_REGION`, else the region nearest you. |
| `--framework <name>` | The guide: `nextjs`, `react`, `vue`, `nuxt`, `tanstack-start`, `react-router`, `express`, `fastapi`, `flask`, `django` or `go`, or an API's (`fastapi-api`), which is `--api`. Default: detected. |
| `--api` | The framework's API guide: an API that accepts your app's access tokens. |
| `--calls-api <name>` | The app calls an API of yours, made with `express`, `fastapi`, `flask`, `django` or `go`. |
| `--sign-in <way>` | Where the sign-in screen is: `hosted`, your Pontive sign-in page, or `embedded`, the widgets on your own `/login` and `/signup`. The framework's guide that way, for the same app; by default its own guide. |
| `--instance <folder>` | Use the instance of the app or API in that folder. |
| `--name <name>` | The project's name. Default: from `package.json`, `pyproject.toml` or `go.mod`. |
| `--tenancy-mode <b2c\|b2b>` | The new instance's mode. Default `PONTIVE_TENANCY_MODE`, else `b2c`. `b2b` is written to `.env.local` as `PONTIVE_TENANCY_MODE`, so the dev server's keyless mode creates any later instance in it too. An app that needs fine-grained authorization starts in `b2b`: a `b2c` instance can't enable it until its project is upgraded. |
| `--mcp <agent>` | Connect `claude-code`, `cursor`, `gemini-cli` or `codex` to Pontive's MCP server with the new secret key. |
| `--no-mcp` | Do not offer to. |

**Connecting your coding agent.** When `init` knows the agent (from its
environment variable, or a `.mcp.json`, `.cursor/` or `.gemini/` in the
project), it offers to add Pontive's hosted MCP server, with the secret key, to
that agent's project config (`.mcp.json`, `.cursor/mcp.json`,
`.gemini/settings.json`) and gitignores the file. It never writes a key into a
file git already tracks. Codex keeps its config in your home directory, so
`init` prints what to add instead.

### Unclaimed instances

An unclaimed instance is a sandbox instance with Free's limits that
Pontive deletes, with its users, **7 days** after it was created unless it is
claimed. Its sign-in accepts only loopback redirects (`localhost` and
`127.0.0.1`, any port). At most 3 can be created per IP address per day.

`pontive claim` mints a claim link: single use, valid for an hour. Open it,
sign in or sign up, choose a workspace, and the instance moves into it intact:
its ids, issuer, users, apps and keys do not change, so nothing in your app
does. The CLI then removes the claim token from `.pontive/keyless.json`.
`--no-wait` prints the link and returns; `--timeout <seconds>` changes how long
it waits.

When an unclaimed instance has expired, or was claimed by someone else, the CLI
says so and stops (exit `5`); it never creates a replacement silently, since
the new instance would have none of your users. `pontive init --reset` creates
a new one when you choose to.

## Migrating users: `pontive migrate`

Moves users, their passwords, TOTP and social sign-ins, and organizations with
their members from another system into a Pontive instance. Everything goes
through the management API with the instance's secret key, read from
`PONTIVE_SECRET_KEY` (never a flag); the key's region picks the API
(`pontive_sk_us_…` or `pontive_sk_sandbox_us_…` → `api.us.pontive.com`), and `PONTIVE_MGMT_URL`
overrides it in development.

```sh
export PONTIVE_SECRET_KEY=pontive_sk_us_…
pontive migrate source create --name "Auth0 production" --type auth0     # → msrc_…
pontive migrate export auth0 --hashes hashes.ndjson                       # → pontive-users.ndjson
pontive migrate import pontive-users.ndjson --source msrc_…               # a dry run
pontive migrate import pontive-users.ndjson --source msrc_… --apply       # asks, then imports
pontive migrate records uimp_… --outcome failed
pontive migrate revert uimp_… --apply                                     # undo
```

| Subcommand | Does |
| --- | --- |
| `export <provider> [--out file]` | Writes the provider's users, then its organizations, as `pontive-users/v1`. |
| `import <file> [--run uimp_…] [--source msrc_…] [--apply]` | Creates an import run (or uses `--run`), sends users in batches of 100, each with its `root_roles` for the server to grant, then sends organizations in batches of 100 rows and 1,000 members, one batch at a time. |
| `run <provider> --source msrc_… [--apply]` | `export` and `import` in one go, with nothing written to disk. |
| `status [uimp_…]` | A run with its options and counters, or the latest runs. |
| `records <uimp_…> [--outcome failed] [--kind user\|organization]` | Every record of a run, page by page. |
| `revert <uimp_…> [--apply]` | What the run created that can be deleted; with `--apply`, deletes it, calling until nothing remains. |
| `source create\|get\|update\|validate\|list\|delete` | Migration sources: `--name`, `--type`, and Firebase's hash parameters. |

**Dry run first, always.** `import`, `run` and `revert` only dry-run without
`--apply`: every batch is sent with `dry_run: true` and the report says what
would happen. With `--apply` the CLI runs the full dry run, prints its
summary, asks, and then applies the same batches. `--yes` answers the
question. In a dry run, an organization whose members are users the same
import creates is reported as *pending users*, not failed: a dry run creates
no users for it to find.

**Resumable.** `import` keeps `.pontive-import-state.json` beside the file:
the run, the file's SHA-256, the phase and the last batch applied. Run the
same command again and it continues in the same run from the next batch;
batches are idempotent anyway, since a re-sent row matches what it created and
is skipped. Changing the run's options part way is refused; delete the state
file to start a new run.

**Import options**, fixed on the run once its first batch is applied:

| Option | |
| --- | --- |
| `--on-existing skip\|update` | A row matching an existing user, by its legacy id or `external_id` (never by email). Default `skip`. |
| `--allow-weak-passwords` | An imported password that breaks the password policy is not forced to change at first sign-in. |
| `--identity-connection google=app_…:google` | Import external identities of that type into that app's connection. Repeatable. Without one for a type, those identities are left out (counted in the report) and the users re-link by email at their first sign-in. |
| `--totp-app app_…` | Store imported TOTP secrets under that app's issuer. Repeatable. Without one, TOTP secrets are left out and the users enroll again. |
| `--no-events` | No `user.created` per imported user. |
| `--role-map org:admin=owner,org:member=member` | Organization roles and root roles (`root_roles`, Cognito's groups). With a map, a member holding a role it does not name is left out of the organization, and a user holding a root role it does not name is imported without root roles, both reported (`role_not_mapped`); without one, roles are sent as exported. A new organization needs an `owner`; the root's owner is never imported (`owner_requires_transfer`). |
| `--name <name>` | The run's name. |
| `--delete-after` | With `--apply`: delete the file and its state once applied. |

**Root roles.** `import` sends each user's `root_roles`, mapped through
`--role-map`, with the user in `POST /v1/users/import`, and the server makes
the imported user a root member with them in the same batch: a created user,
and a matched user who is not a root member yet. A user who is a root member
already is skipped, or given the file's roles with `--on-existing update`. The
server checks each row and answers it: a role the `root` type lacks
(`role_not_found`), an inherited-only one (`role_not_assignable`), `owner`,
which import never grants nor takes away (`owner_requires_transfer`), or a
deactivated user (`user_not_active`) leaves the user imported without root
roles, reported as a `root_member` failure. The dry run reports what the
server would do. A batch carrying root roles needs `sys:root:grant` on the
root, dry run included. Revert removes the root memberships the run created.

This needs a Pontive API that grants `root_roles` in the user import:
identity-svc 1.174.0 or later, and the management-api release that follows
it. An older API
ignores the field, so `import` checks each answer and stops with
`server_too_old` when a row sent with root roles comes back without its root
membership; the dry run goes first, so nothing is imported. Re-run with an older
CLI that grants them itself, `npx pontive@1.21.0 migrate import …`, or wait
for the API to be updated.

**The report** at the end has the counts (created, updated, skipped, failed)
for users, organizations and root members, the failures grouped by error code with the rows'
keys (`login_id_conflict`, `owners_required`, `password_hash_invalid`, …),
the warnings, how many password users were exported without a hash (they set
a new password by email at their first Pontive sign-in), and what to do next.

### Exporters

Each reads its provider's own credentials from the environment. The heavy SDKs
are not installed with `pontive`: run with `npx -p pontive -p pg pontive …`,
or `npm install --no-save pg` in the directory, and the CLI says which.

| Provider | Reads | Environment | Passwords | TOTP | Organizations |
| --- | --- | --- | --- | --- | --- |
| `auth0` | Management API users export job; organizations and members with roles | `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET` (scopes `read:users`, `read:organizations`, `read:organization_members`, `read:organization_member_roles`) | bcrypt, from Auth0 support's hash export, decrypted, with `--hashes <file>` | not exported | yes |
| `clerk` | Backend API users, organizations, memberships | `CLERK_SECRET_KEY` | from the dashboard's CSV export, `--csv <file>` | from the same CSV | yes |
| `supabase` | `auth.users`, `auth.identities`, `auth.mfa_factors` over Postgres; never the app's tables | `SUPABASE_DB_URL` (or `--db-url`); needs `pg` | bcrypt | verified TOTP factors | none |
| `firebase` | Admin SDK `listUsers` | `GOOGLE_APPLICATION_CREDENTIALS`; needs `firebase-admin` | Firebase scrypt; the account needs `firebaseauth.configs.getHashConfig` | not exportable | none |
| `cognito` | `ListUsers`; groups as root roles (`root_roles`) and as `metadata.cognito_groups` | AWS credentials, `--user-pool-id`; needs `@aws-sdk/client-cognito-identity-provider` | none: users reset | none | none |

`--external-id none` leaves `external_id` unset; by default it is the
provider's user id, as `legacy_subject` always is, so an app whose database
keys users by the old id keeps working. Users without an email (phone-only)
are left out and listed: Pontive requires one. Microsoft and Entra identities
are left out (their subject differs per app registration, so Pontive cannot
import it); those users re-link by email. Firebase's hash parameters go on the
migration source, never in the file:

```sh
FIREBASE_SIGNER_KEY=… pontive migrate source create --name Firebase --type firebase \
  --salt-separator Bw== --rounds 8 --mem-cost 14       # or --hash-config <file>
PONTIVE_SAMPLE_PASSWORD=… pontive migrate source validate msrc_… --file pontive-users.ndjson --email known@user.com
```

### The `pontive-users/v1` format

NDJSON, one JSON object per line. Any system can write it and skip `export`:

```json
{"format":"pontive-users/v1","source_type":"auth0","exported_at":"2026-12-02T10:00:00Z"}
{"kind":"user","legacy_subject":"auth0|65f2c1…","email":"jane@acme.com","email_verified":true,"password_hash":{"hasher":"bcrypt","value":"$2b$10$…"}}
{"kind":"organization","external_id":"org_8Hq2…","name":"Acme Corp","members":[{"legacy_subject":"auth0|65f2c1…","roles":["owner"]}]}
{"kind":"summary","users":1,"organizations":1,"password_users_without_hash":0}
```

- The header (first line) and the summary (last line) are optional.
- A `user` line is `POST /v1/users/import`'s user object, an `organization`
  line `POST /v1/organizations/import`'s organization object, each with
  `kind` beside its fields. Users come before organizations.
- `legacy_subject` needs a migration source on the run (`--source`).
- `root_roles` on a `user` line is the user's roles on the instance root, as
  the source names them: `import` maps them through `--role-map` and sends them
  with the user, and the server grants them in the batch (above).

An export holds password hashes and TOTP secrets: the CLI writes it with mode
`0600` and refuses to overwrite one (`--force`). Keep it out of git and delete
it once imported (`--delete-after`). The CLI never prints a credential, hash,
TOTP secret or password.

### Agent mode

As for every command (below): JSON only on stdout, and never a prompt, so
`import --apply`, `run --apply`, `revert --apply` and `source delete` need
`--yes`; without it they stop before calling anything, with exit `2`. An
agent runs the dry run, reads its `report`, and applies with
`--apply --yes`.

```json
{ "ok": true, "command": "migrate", "run_id": "uimp_…", "applied": false,
  "report": { "dry_run": true, "users": { "created": 97, "updated": 0, "skipped": 1, "failed": 2 },
              "failures": [{ "code": "login_id_conflict", "kind": "user", "count": 2, "keys": ["auth0|7a01…", "jo@acme.com"] }],
              "password_users_without_hash": 0, "next_steps": ["…"] } }
```

## Agent mode

On when `CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI` or `CI` is
set, or with `--json`:

- no prompts: a confirmation without `--yes` is answered no;
- exactly one JSON object on stdout (progress goes to stderr);
- the claim link is printed, never opened;
- writes outside `.env.local`, `.pontive/` and the files `init` scaffolds (the
  agent's MCP config, say), and replacing a file of yours with the guide's,
  need `--yes`.

```json
{ "ok": false, "command": "init", "error": { "code": "unclaimed_instance_limit", "message": "…" }, "retry_after": 3600 }
```

| Exit code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | Error |
| `2` | Cancelled (declined, or `--yes` missing in agent mode) |
| `3` | Rate limited; `retry_after` is in seconds |
| `4` | Sign-in required |
| `5` | The unclaimed instance expired or was claimed away |

An agent that cannot wait 5 minutes runs `pontive claim --no-wait`, gives the
user the link, and checks later with `pontive status`.

The CLI never prints a secret or the claim token. Server errors are retried
with the same idempotency key, so a retry never creates a second instance.

## Environment

| Variable | |
| --- | --- |
| `PONTIVE_API_URL` | Where the provisioning routes live. Default `https://api.pontive.com`. |
| `PONTIVE_SECRET_KEY` | `migrate`: the instance's secret key. |
| `PONTIVE_MGMT_URL` | `migrate`: the management API. Default `https://api.{region}.pontive.com`, the key's region. |
| `PONTIVE_REGION` | The default for `--region`. |
| `PONTIVE_MCP_URL` | The MCP server `init` connects agents to. Default `https://mcp.pontive.com/mcp`, one URL for every region. |

## Development

Commands live one per module in `src/commands/`, each exporting `command`; the
router finds them there, so a new command is a new file. `npm test`,
`npm run typecheck` and `npm run build` in this directory.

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
