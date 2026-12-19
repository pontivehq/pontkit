# @pontive/nextjs

Pontive for Next.js (App Router): the React components, the auth proxy rewrites and server-side sessions (`/server`).

```sh
npm install @pontive/nextjs
```

## Docs

- Quickstart: https://www.pontive.com/docs/quickstart/nextjs
- Server sessions: https://www.pontive.com/docs/sdk/server-sessions
- The auth proxy: https://www.pontive.com/docs/sdk/auth-proxy
- Components, props and events: https://www.pontive.com/docs/sdk/bindings

No Pontive account yet? `npx pontive@latest init` installs this package, writes the auth route, the provider and the middleware, and creates a development instance you claim later.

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
