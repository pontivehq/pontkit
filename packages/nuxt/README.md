# @pontive/nuxt

Pontive for Nuxt 4, as one module. Your app's server holds the session in a sealed cookie, and the browser holds no token. The module adds:

- the sign-in routes under `/api/auth` (sign-in, its callback, sign-out, the organization switch, the widgets' frontend API), and a server middleware that keeps each request's session fresh;
- `getSession(event)` and `requireSession(event)` for your server routes, from `@pontive/nuxt/server`;
- `@pontive/vue` on the page, set up from the server's session, so the server's render and the browser's agree: `useAuth()`, `<PontiveProvider>`, `<SignedIn>` / `<SignedOut>`, and a component for each of Pontive's web components (`<Signin>`, `<AccountMenu>`, `<OrganizationSwitcher>`, `<MemberManagement>` and more), imported automatically;
- `pontive-auth`, a route middleware for pages only signed-in users see.

```sh
npm install @pontive/nuxt
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@pontive/nuxt'],
})
```

```sh
# .env: your app's settings in the Pontive dashboard. Read on the server only.
PONTIVE_ISSUER=https://<instance>.auth.<region>.pontive.dev
PONTIVE_CLIENT_ID=app_...
PONTIVE_CLIENT_SECRET=...
PONTIVE_SESSION_SECRET=...   # 32 characters or more: openssl rand -hex 32
```

Register `http://localhost:3000/api/auth/callback` as the app's redirect URL.

```vue
<!-- app/app.vue -->
<script setup lang="ts">
const { user } = useAuth()
</script>

<template>
  <PontiveProvider>
    <template v-if="user">
      <AccountMenu />
      <p>Signed in as {{ user.email }}</p>
      <form action="/api/auth/logout" method="post"><button>Sign out</button></form>
    </template>
    <form v-else action="/api/auth/login"><button>Sign in</button></form>
  </PontiveProvider>
</template>
```

```ts
// server/api/orders.get.ts
import { requireSession } from '@pontive/nuxt/server'

export default defineEventHandler((event) => {
  const session = requireSession(event) // a 401 when no one is signed in
  return listOrders(session.user.id)
})
```

```vue
<!-- app/pages/settings.vue: signed-out visitors sign in first, and come back -->
<script setup lang="ts">
definePageMeta({ middleware: 'pontive-auth' })
</script>
```

## Configuration

The `PONTIVE_*` variables are the dashboard's and `pontive init`'s. Nuxt's own runtime config variables win where set: `NUXT_PONTIVE_ISSUER`, `NUXT_PONTIVE_CLIENT_ID`, `NUXT_PONTIVE_CLIENT_SECRET`, `NUXT_PONTIVE_SESSION_SECRET`. Nuxt reads `.env` in development and `nuxt preview`; in production, set them in your host's environment.

Options, under `pontive` in `nuxt.config.ts`:

| Option | Default | |
|---|---|---|
| `basePath` | `/api/auth` | Where the sign-in routes live. |
| `signInPath`, `signUpPath` | none | Your own sign-in and sign-up pages, with `<Signin>` and `<Signup>` on them. Without them, sign-in is Pontive's hosted page. |
| `afterSignInPath`, `afterSignOutPath` | `/` | Where a sign-in that did not start from a page, and a sign-out, land. |
| `api` | none | Your API, which sign-in asks a token for: `{ resource, scopes }`. `resource` defaults to `PONTIVE_API_IDENTIFIER`, so `api: { scopes: ['read'] }` is enough. The session's `accessToken` is then addressed to it. |

The pages that read the session are rendered on the server for each request: keep server rendering on for them, and never cache them for everyone.

## Docs

- Quickstart: https://www.pontive.com/docs/quickstart/nuxt
- Components, props and events: https://www.pontive.com/docs/sdk/bindings
- Server sessions: https://www.pontive.com/docs/sdk/server-sessions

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
