# @pontive/react-router

Pontive for React Router 8 in framework mode. Your app's server holds the session in a sealed cookie, and the browser holds no token. The package gives you:

- `pontiveMiddleware()`, a route middleware for `app/root.tsx`: each request's session kept fresh and left on the router context;
- `handleAuth`, the loader and action of a resource route under `/api/auth`: sign-in, its callback, sign-out, the organization switch and the widgets' frontend API;
- `getSession()`, `requireSession()` and `requireAuth()` for your loaders and actions, and `getPontive()` for the root loader, from `@pontive/react-router/server`;
- `@pontive/react` on the page: `<PontiveProvider>`, `<SignedIn>` / `<SignedOut>`, and a component for each of Pontive's web components (`<Signin>`, `<AccountMenu>`, `<OrganizationSwitcher>`, `<MemberManagement>` and more), with React Router as the provider's router.

```sh
npm install @pontive/react-router
```

```sh
# .env: your app's settings in the Pontive dashboard. Read on the server only.
PONTIVE_ISSUER=https://<instance>.auth.<region>.pontive.dev
PONTIVE_CLIENT_ID=app_...
PONTIVE_CLIENT_SECRET=...
PONTIVE_SESSION_SECRET=...   # 32 characters or more: openssl rand -hex 32
```

Register `http://localhost:5173/api/auth/callback` as the app's redirect URL.

```tsx
// app/root.tsx
import { Outlet } from 'react-router'
import { PontiveProvider } from '@pontive/react-router'
import { getPontive, pontiveMiddleware } from '@pontive/react-router/server'
import type { Route } from './+types/root'

export const middleware: Route.MiddlewareFunction[] = [pontiveMiddleware()]

export async function loader({ context }: Route.LoaderArgs) {
  return { pontive: await getPontive(context) }
}

export default function App({ loaderData }: Route.ComponentProps) {
  return (
    <PontiveProvider {...loaderData.pontive}>
      <Outlet />
    </PontiveProvider>
  )
}
// Layout, links and ErrorBoundary: as your app has them
```

```ts
// app/routes.ts
import { type RouteConfig, index, route } from '@react-router/dev/routes'

export default [
  index('routes/home.tsx'),
  route('api/auth/*', 'routes/auth.ts'),
] satisfies RouteConfig
```

```ts
// app/routes/auth.ts
import { handleAuth } from '@pontive/react-router/server'

export const loader = handleAuth
export const action = handleAuth
```

```tsx
// app/routes/home.tsx
import { AccountMenu } from '@pontive/react-router'
import { getSession } from '@pontive/react-router/server'
import type { Route } from './+types/home'

export function loader({ context }: Route.LoaderArgs) {
  // The user, never the session: the session holds the access token.
  return { user: getSession(context)?.user ?? null }
}

export default function Home({ loaderData: { user } }: Route.ComponentProps) {
  if (!user) {
    return <form action="/api/auth/login"><button>Sign in</button></form>
  }
  return (
    <>
      <AccountMenu />
      <p>Signed in as {user.email}</p>
      <form action="/api/auth/logout" method="post"><button>Sign out</button></form>
    </>
  )
}
```

```ts
// app/routes/settings.tsx: signed-out visitors sign in first, and come back
import { requireAuth, requireSession } from '@pontive/react-router/server'
import type { Route } from './+types/settings'

export async function loader(args: Route.LoaderArgs) {
  const session = requireAuth(args)
  return { settings: await readSettings(session.user.id) }
}

// An action that changes data refuses a signed-out caller with a 401.
export async function action({ context, request }: Route.ActionArgs) {
  const session = requireSession(context)
  await saveSettings(session.user.id, await request.formData())
}
```

`requireAuth()` goes in the page's loader, not a middleware: a client-side navigation reaches the server only for a route with a loader. It decides what the page shows; the actions and resource routes behind it check the session themselves. A loader returns what the page shows (`session.user`), never the session, which holds the access token.

## Configuration

`pontiveMiddleware()` reads the `PONTIVE_*` variables, the dashboard's and `pontive init`'s, on the first request, never at module scope; whatever its config names wins. `react-router dev` reads `.env` and `.env.local`; `react-router-serve` reads neither, so in production set them in your host's environment (or `node --env-file=.env`).

| Option | Default | |
|---|---|---|
| `basePath` | `/api/auth` | Where the sign-in routes live; the resource route in `app/routes.ts` moves with it. |
| `signInPath`, `signUpPath` | none | Your own sign-in and sign-up pages, with `<Signin>` and `<Signup>` on them. Without them, sign-in is Pontive's hosted page, through `/api/auth/login`. |
| `afterSignInPath`, `afterSignOutPath` | `/` | Where a sign-in that did not start from a page, and a sign-out, land. |
| `api` | none | Your API, which sign-in asks a token for: `{ resource, scopes }`. `resource` defaults to `PONTIVE_API_IDENTIFIER`, so `pontiveMiddleware({ api: { scopes: ['read'] } })` is enough. The session's `accessToken` is then addressed to it. |

The pages that read the session are rendered on the server for each request: never cache them for everyone.

## Docs

- Quickstart: https://www.pontive.com/docs/quickstart/react-router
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
