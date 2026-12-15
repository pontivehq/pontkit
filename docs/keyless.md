# Environment variables and keyless mode

## The variables

`@pontive/server` (and `pontiveAuth()` in `@pontive/nextjs/server`) reads these
when a field is not passed. A value passed in code always wins.

| Variable | Holds | Read by |
|---|---|---|
| `PONTIVE_ISSUER` | the instance's issuer, its auth domain origin | `issuer` |
| `PONTIVE_CLIENT_ID` | the app's id | `clientId`, and the provider's `appId` through `providerProps()` |
| `PONTIVE_CLIENT_SECRET` | a confidential (`web`) app's client secret | `clientSecret` |
| `PONTIVE_SESSION_SECRET` | 32+ random characters, generated locally, never by Pontive | `sessionSecret` |
| `PONTIVE_SECRET_KEY` | the instance's secret key, for management calls and the MCP server | your server code |
| `PONTIVE_INSTANCE_ID` | the instance's id, not secret | support, `X-Pontive-Instance-ID` callers |
| `PONTIVE_PROXY_HOPS` | how many proxies in front of the app's server append to `X-Forwarded-For` (default 1) | `proxyHops` |

Keyless mode adds four switches: `PONTIVE_KEYLESS` (`0` turns it off), `PONTIVE_API_URL`
(where the provisioning routes live, default `https://api.pontive.com`), `PONTIVE_REGION`
(`us`, `eu`, `au`; default: the region nearest you) and `PONTIVE_TENANCY_MODE` (`b2c` or `b2b`,
the mode a new instance is created in; `tenancyMode` in code; default `b2c`, below).

So a Next.js app needs no configuration in code:

```ts
// lib/pontive.ts
import { pontiveAuth } from "@pontive/nextjs/server";

export const pontive = pontiveAuth();
```

The browser never needs a copy of the client id (no `NEXT_PUBLIC_` variable): render the
provider with the props the server gives it.

```tsx
// app/layout.tsx, a server component
import { pontive } from "@/lib/pontive";
import { Providers } from "./providers";

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers {...await pontive.providerProps()}>{children}</Providers>
      </body>
    </html>
  );
}
```

```tsx
// app/providers.tsx
"use client";
import { Provider, type ProviderProps } from "@pontive/nextjs";

export function Providers({ children, ...props }: Pick<ProviderProps, "appId" | "domain" | "claimUrl"> & { children: React.ReactNode }) {
  return <Provider {...props} signinUrl="/login">{children}</Provider>;
}
```

`providerProps()` answers `{ appId, domain, claimUrl?, … }`: the app's id; the SDK's route
(`basePath`, default `/api/auth`) for a confidential app, or the auth proxy's path (`authPath`,
default `/__pontive`) for a browser-SDK app; and, while the instance is an unclaimed one this
project created, the claim route (below). A confidential app's props also carry server mode and
its sign-in pages, and every app's the instance's runtime config
([the provider's props](server-sessions.md#the-providers-props)).

## Keyless mode

In development, with no issuer passed and no `PONTIVE_ISSUER`, the SDK needs no Pontive account:
on the first request it creates an **unclaimed development instance** and uses it (pontive-spec
47 §6.2).

1. **Development only.** `NODE_ENV === "development"` (`next dev`, `vite`) and not turned off
   with `PONTIVE_KEYLESS=0`. Anywhere else a missing issuer is the usual `issuer is required`
   error; a production build never provisions anything.
2. **Reuse first.** When `.pontive/keyless.json` exists and its `expires_at` is in the future,
   that instance is used, with the secrets in `.env.local`.
3. **Create once.** Otherwise the SDK takes the lock `.pontive/keyless.lock` (two dev workers
   never create two instances), calls `POST https://api.pontive.com/v1/unclaimed-instances` for a
   `web` app whose redirect URIs are `http://localhost{basePath}/callback` and
   `http://127.0.0.1{basePath}/callback` (no port: on a sandbox instance a loopback URI
   without a port matches any port), and writes:
   - `.env.local`: `PONTIVE_ISSUER`, `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET`,
     `PONTIVE_SECRET_KEY`, `PONTIVE_INSTANCE_ID` and a `PONTIVE_SESSION_SECRET` generated on your
     machine, **appended**: a `PONTIVE_*` line already in the file is never overwritten;
   - `.pontive/keyless.json`: `{ instance_id, issuer, app_id, claim_token, expires_at, region }`,
     readable by you only. The claim token is the instance's ownership: never commit, log or
     share it;
   - `.gitignore`: `.env.local` and `.pontive/`, when not already listed.

   The values are used at once, in the running process (Next.js reads `.env.local` only when it
   starts), and put in `process.env` for your own code until the restart.
4. **One message.** The console shows a box with the instance id, its region, the date Pontive
   deletes it, and how to claim it. It never shows a secret.
5. **Expired, or claimed away.** An expired `keyless.json` stops the app with a message saying
   so, and a `401` from the instance (its keys revoked) is reported the same way. The SDK never
   creates a second instance over the first, since the new one would have none of the users you
   created. `npx pontive init --reset` creates a new one.

**The tenancy mode.** An instance is created `b2c` unless you ask for `b2b`, with
`tenancyMode: "b2b"` or `PONTIVE_TENANCY_MODE=b2b` (`npx pontive init --tenancy-mode b2b` writes the
variable for you). In `b2c` every user gets one organization of their own, their space, and
fine-grained authorization (custom resource types) can't be turned on until the project is
upgraded to `b2b`, once and for good. An app that shares resources between users, or needs
resource types, starts in `b2b`; its B2B uplift and organization meter start when it is claimed.
The mode is read only when an instance is created: a reused one keeps the mode it was created
in, and anything but `b2b` or `b2c` stops the app with an error rather than creating a `b2c`
instance.

An edge runtime has no file system: there keyless mode can't run, and a middleware on it lets
requests through without a session until the dev server restarts with the variables in
`.env.local` (Next.js 16's `proxy.ts` runs on Node.js, where this does not arise).

### What an unclaimed instance is

A `sandbox` instance in Pontive's holding workspace, with Free's features and limits,
deleted with its users 7 days after it was created unless someone claims it. Its redirect URIs
and origins are loopback only; its branding and emails are Pontive's defaults. At most 3 a day
per IP address. See [unclaimed instances](https://www.pontive.com/docs/unclaimed-instances).

### Claiming it

Claiming moves the instance, intact, into a workspace of yours: the issuer, the app, the client
secret, the secret key and every user keep working, and nothing in `.env.local` changes.

- **The banner.** `<pont-provider>` shows a development banner on every page while the instance
  is unclaimed (pontkit-core 1.86.0+): the deletion date and **Claim it**, dismissible for the
  session, and no longer dismissible from 24 hours before the deletion.
- **The claim route.** While the instance is this project's unclaimed one (`keyless.json` names
  the issuer the app uses and still holds its claim token), the SDK answers
  `GET {basePath}/claim` (`/api/auth/claim`): it mints a one-hour, single-use claim link with the
  claim token, which stays on the server, and redirects the browser to it.
  `providerProps().claimUrl` is that route, so the banner's **Claim it** goes there. Without it
  the banner links to the docs.
- **The CLI.** `npx pontive claim` mints the link, opens it, and waits until the claim is done.

### For tools: `@pontive/server/keyless`

The provisioning client and the file handling are exported for the `pontive` CLI and other
tools, so they write the same files the same way:

| Export | Does |
|---|---|
| `createUnclaimedInstance(body, { apiUrl?, fetch?, idempotencyKey? })` | `POST /v1/unclaimed-instances`, with `X-Idempotency-Key`; retries a network failure, 500, 502 or 504 once with the same key |
| `getUnclaimedInstance(instanceId, claimToken, opts?)` | `GET /v1/unclaimed-instances/{id}` with `X-Pontive-Claim-Token`: the status, for polling |
| `createClaimLink(instanceId, claimToken, opts?)`, `claimLinkFor(record, opts?)` | `POST …/claim-links`: a one-hour claim link |
| `PontiveApiError` | a refusal: `status`, `code`, `retryAfter` |
| `ensureKeylessInstance({ dir, redirectUris, client, region?, name?, app?, tenancyMode?, apiUrl?, fetch?, reset?, lock? })` | the whole of steps 2, 3 and 5 above; `reset: true` replaces the instance |
| `readKeylessRecord(dir)`, `writeKeylessRecord(dir, record)`, `keylessExpired(record)` | `.pontive/keyless.json` |
| `withKeylessLock(dir, fn, { timeoutMs?, staleMs?, pollMs? })` | `.pontive/keyless.lock`, taken over when stale |
| `appendEnvLocal(dir, vars)`, `readEnvLocal(dir)`, `parseEnvFile(text)` | `.env.local`, appending only |
| `ensureGitignore(dir)` | `.env.local` and `.pontive/` in `.gitignore` |
| `generateSessionSecret()`, `envVarsFor(instance, sessionSecret)`, `loopbackCallbacks(basePath?)` | the values written |
| `keylessMessage(record, { created? })`, `goneMessage(record, why)` | the console texts, with no secrets |
| `KeylessInstanceGoneError`, `KeylessUnavailableError` | expired or refused; no file system |

They handle the secrets in plain text, as the dev server receives them. A caller that sends an
`encryption_key` gets `encrypted_secrets`, a JWE, back instead, and decrypts it itself.
