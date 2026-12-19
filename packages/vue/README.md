# @pontive/vue

Pontive for Vue 3: the `createPontive()` plugin, `<PontiveProvider>`, `useAuth()`, `requireAuth()` for Vue Router, `<SignedIn>` / `<SignedOut>`, and a component for each of Pontive's web components (`<Signin>`, `<Signup>`, `<AccountMenu>`, `<OrganizationSwitcher>`, `<MemberManagement>` and more).

```sh
npm install @pontive/vue @pontive/pontkit-loader
```

```ts
// vite.config.ts: the dev proxy to your instance, from PONTIVE_ISSUER and PONTIVE_CLIENT_ID in .env.local
import { pontive } from "@pontive/pontkit-loader/vite";
export default defineConfig({ plugins: [vue(), pontive()] });
```

```ts
// main.ts
import { createPontive } from "@pontive/vue";

const app = createApp(App);
app.use(createPontive({ domain: "/__pontive", appId: import.meta.env.PONTIVE_CLIENT_ID }));
app.use(router);
app.mount("#app");
```

```vue
<!-- App.vue: once, around the router's view -->
<script setup lang="ts">
import { PontiveProvider } from "@pontive/vue";
</script>

<template>
  <PontiveProvider>
    <RouterView />
  </PontiveProvider>
</template>
```

```ts
// router: the sign-in page, and a page only a signed-in user sees
import { requireAuth } from "@pontive/vue";

routes: [
  { path: "/login", component: () => import("./views/SignInView.vue") }, // <Signin />
  { path: "/signup", component: () => import("./views/SignUpView.vue") }, // <Signup />
  { path: "/", component: HomeView, beforeEnter: requireAuth() },
];
```

```vue
<!-- any component -->
<script setup lang="ts">
import { AccountMenu, useAuth } from "@pontive/vue";

const { user, getToken } = useAuth();

async function loadOrders() {
  const res = await fetch("/api/orders", {
    headers: { Authorization: `Bearer ${await getToken()}` },
  });
  return res.json();
}
</script>

<template>
  <p>Signed in as {{ user?.email }}</p>
  <AccountMenu />
</template>
```

The widgets load from Pontive's CDN at the release the platform decides; nothing in your bundle pins them. Inputs reach the elements as properties, so objects and arrays work as props, and their events are listeners (`@organization-changed`).

## Docs

- Quickstart: https://www.pontive.com/docs/quickstart/vue
- Components, props and events: https://www.pontive.com/docs/sdk/bindings
- The auth proxy: https://www.pontive.com/docs/sdk/auth-proxy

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
