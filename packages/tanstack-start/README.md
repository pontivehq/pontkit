# @pontive/tanstack-start

Pontive for TanStack Start. Your app's server holds the session in a sealed cookie, and the browser holds no token. The package gives you:

- `pontiveMiddleware()`, a request middleware for `src/start.ts`: the sign-in routes under `/api/auth` (sign-in, its callback, sign-out, the organization switch, the widgets' frontend API), and each request's session kept fresh;
- `getSession()`, `requireSession()` and `sessionMiddleware` for your server functions and server routes, from `@pontive/tanstack-start/server`;
- `getPontive()`, a server function the root route loads, so every route's context knows who is signed in, on the server and in the browser alike;
- `@pontive/react` on the page: `<PontiveProvider>`, `<SignedIn>` / `<SignedOut>`, and a component for each of Pontive's web components (`<Signin>`, `<AccountMenu>`, `<OrganizationSwitcher>`, `<MemberManagement>` and more);
- `requireAuth()`, a route's `beforeLoad` for pages only signed-in users see.

```sh
npm install @pontive/tanstack-start
```

```sh
# .env.local: your app's settings in the Pontive dashboard. Read on the server only.
PONTIVE_ISSUER=https://<instance>.auth.<region>.pontive.dev
PONTIVE_CLIENT_ID=app_...
PONTIVE_CLIENT_SECRET=...
PONTIVE_SESSION_SECRET=...   # 32 characters or more: openssl rand -hex 32
```

Register `http://localhost:3000/api/auth/callback` as the app's redirect URL.

```ts
// src/start.ts
import { createCsrfMiddleware, createStart } from '@tanstack/react-start'
import { pontiveMiddleware } from '@pontive/tanstack-start/server'

export const startInstance = createStart(() => ({
  requestMiddleware: [
    // Start's own check on server functions, which a createStart() of your own turns off.
    createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === 'serverFn' }),
    pontiveMiddleware(),
  ],
}))
```

```tsx
// src/routes/__root.tsx
import { Outlet, createRootRoute } from '@tanstack/react-router'
import { PontiveProvider, getPontive } from '@pontive/tanstack-start'

export const Route = createRootRoute({
  beforeLoad: async () => ({ pontive: await getPontive() }),
  component: () => (
    <PontiveProvider {...Route.useRouteContext().pontive}>
      <Outlet />
    </PontiveProvider>
  ),
  // head, shellComponent: as your app has them
})
```

```tsx
// src/routes/index.tsx
import { createFileRoute } from '@tanstack/react-router'
import { AccountMenu } from '@pontive/tanstack-start'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  const { session } = Route.useRouteContext().pontive
  if (!session) {
    return <form action="/api/auth/login"><button>Sign in</button></form>
  }
  return (
    <>
      <AccountMenu />
      <p>Signed in as {session.user.email}</p>
      <form action="/api/auth/logout" method="post"><button>Sign out</button></form>
    </>
  )
}
```

```ts
// A server function that reads private data names sessionMiddleware: it
// refuses a signed-out caller, and its handler gets context.session.
import { createServerFn } from '@tanstack/react-start'
import { sessionMiddleware } from '@pontive/tanstack-start/server'

export const getOrders = createServerFn()
  .middleware([sessionMiddleware])
  .handler(({ context }) => listOrders(context.session.user.id))
```

```tsx
// src/routes/settings.tsx: signed-out visitors sign in first, and come back
export const Route = createFileRoute('/settings')({ beforeLoad: requireAuth(), component: Settings })
```

`requireAuth()` decides what the page shows; the server functions behind it check the session themselves. In a server route's handler, `getSession()` gives the session or null.

## Configuration

`pontiveMiddleware()` reads the `PONTIVE_*` variables, the dashboard's and `pontive init`'s, on the first request, never at module scope; whatever its config names wins. TanStack Start reads `.env.local` and `.env` in development and `vite preview`; in production, set them in your host's environment.

| Option | Default | |
|---|---|---|
| `basePath` | `/api/auth` | Where the sign-in routes live. |
| `signInPath`, `signUpPath` | none | Your own sign-in and sign-up pages, with `<Signin>` and `<Signup>` on them. Without them, sign-in is Pontive's hosted page, through `/api/auth/login`. |
| `afterSignInPath`, `afterSignOutPath` | `/` | Where a sign-in that did not start from a page, and a sign-out, land. |
| `api` | none | Your API, which sign-in asks a token for: `{ resource, scopes }`. `resource` defaults to `PONTIVE_API_IDENTIFIER`, so `pontiveMiddleware({ api: { scopes: ['read'] } })` is enough. The session's `accessToken` is then addressed to it. |

The pages that read the session are rendered on the server for each request: never cache them for everyone.

## Docs

- Quickstart: https://www.pontive.com/docs/quickstart/tanstack-start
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
