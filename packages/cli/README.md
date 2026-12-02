# pontive

The Pontive CLI. It adds Pontive sign-in to an app, and when you have no
Pontive account yet it creates an **unclaimed development instance** for it:
everything the app needs to run on your machine, plus a link to claim the
instance into your workspace whenever you sign up.

```sh
npx pontive@latest init
```

Node.js 20 or later. Nothing to install first.

## Commands

| Command | Does |
| --- | --- |
| `pontive init` | Detects the framework, installs the pontkit package with your package manager, writes the auth route and middleware, and creates an unclaimed development instance. |
| `pontive claim` | Mints a claim link, opens it in your browser, and waits up to 5 minutes for the claim. |
| `pontive status` | The instance, its region, when it is deleted unless claimed (or that it is claimed), and which `PONTIVE_*` variables are set. Names only, never values. |
| `pontive init --reset` | Creates a new unclaimed instance and points `.env.local` at it, after asking (or with `--yes`). |

`pontive <command> --help` lists each command's options.

### `pontive init`

| Framework | Detected by | Installs | Writes |
| --- | --- | --- | --- |
| Next.js | `next` | `@pontive/pontkit-nextjs` | `lib/pontive.ts`, `app/api/auth/[...pontive]/route.ts`, `middleware.ts` (`proxy.ts` from Next 16); under `src/` when the app is |
| Vite + React | `vite` and `react` | `@pontive/pontkit-react`, `@pontive/pontkit-loader` | `src/pontive.tsx` (the provider), `vite.pontive.ts` (the dev server's `/__pontive` proxy) |
| Express | `express` | `@pontive/pontkit-server` | `pontive.ts`: `pontiveRoutes` and `pontiveSession` middleware |
| Node | anything else | `@pontive/pontkit-server` | `pontive.ts`: `handlePontive(req, res)` for `node:http` |

JavaScript projects get `.js`/`.jsx` files, CommonJS ones `require`. The package
manager is the one whose lockfile is there (npm, pnpm, yarn or bun). `init`
never overwrites a file: one that exists is skipped and reported with what to
add to it by hand. `--framework` overrides the detection; `--skip-install`
leaves the install to you.

Then the instance. Signed out (`pontive login` is not available yet, so always
for now), `init` calls `POST https://api.pontive.com/v1/unclaimed-instances`
and writes:

- **`.env.local`**: `PONTIVE_ISSUER`, `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET`
  (web apps), `PONTIVE_SESSION_SECRET` (generated on your machine),
  `PONTIVE_SECRET_KEY`, `PONTIVE_INSTANCE_ID`. Appended: a line already there
  is never overwritten.
- **`.pontive/keyless.json`**: the instance, its issuer and app, its region,
  its expiry and the **claim token**, which is the instance's ownership. Keep
  it private.
- **`.gitignore`**: `.env.local` and `.pontive/`.

The secrets come back encrypted to a P-256 key the CLI generates for the call
and keeps only in memory, so they never travel in a response body anything in
between could keep. An instance already in `.pontive/keyless.json`, or already
configured in `.env.local`, is used rather than replaced.

| Option | |
| --- | --- |
| `--region <us\|eu\|au>` | Where the instance lives, for good. Default `PONTIVE_REGION`, else the region nearest you. |
| `--name <name>` | The project's name. Default: from `package.json`. |
| `--tenancy-mode <b2c\|b2b>` | Default `b2c`. |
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

An unclaimed instance is a development instance with Free's limits that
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

## Agent mode

On when `CLAUDECODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `GEMINI_CLI` or `CI` is
set, or with `--json`:

- no prompts: a confirmation without `--yes` is answered no;
- exactly one JSON object on stdout (progress goes to stderr);
- the claim link is printed, never opened;
- writes outside `.env.local`, `.pontive/` and the files `init` scaffolds (the
  agent's MCP config, say) need `--yes`.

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
| `PONTIVE_REGION` | The default for `--region`. |
| `PONTIVE_MCP_URL` | The MCP server `init` connects agents to. Default `https://mcp.<region>.pontive.com/mcp`. |

## Development

Commands live one per module in `src/commands/`, each exporting `command`; the
router finds them there, so a new command is a new file. `npm test`,
`npm run typecheck` and `npm run build` in this directory.
