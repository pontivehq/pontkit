# The framework bindings

The bindings wrap `@pontive/pontkit-core`'s elements (`pont-*`), which the loader fetches from the
CDN at the release the platform decides.

| Package | What |
|---|---|
| `@pontive/react` | `PontiveProvider`, the hooks and control components, the widget wrappers |
| `@pontive/nextjs` | `.` re-exports `@pontive/react`; `./server` is the auth proxy and server sessions |
| `@pontive/vue` | the loader plugin, `isPontElement`, `PONT_ELEMENTS` and the element types |
| `@pontive/nuxt` | the Nuxt module: `@pontive/vue` on the page, from the server's session; `./server` reads it in server routes |
| `@pontive/tanstack-start` | `@pontive/react` with the router's navigation; `./server` is the request middleware and the server functions' session |
| `@pontive/react-router` | `@pontive/react` with the router's navigation; `./server` is the root route's middleware, the sign-in routes' resource route and the loaders' session |
| `@pontive/pontkit-loader` | resolves the release (`/v1/frontend/runtime-config`), loads its module and stylesheet with SRI |

Core never imports the auth SDK: `<pont-provider>` is given one (`sdk`). The React `PontiveProvider`
injects `Auth` from `@pontive/oidc-client` (a dependency of `@pontive/react`); Vue and
plain pages set it themselves.

## React

```tsx
import {
  PontiveProvider, SignedIn, SignedOut, Signin, AccountMenu,
  OrganizationSwitcher, useAuthState,
} from "@pontive/react";

export function App() {
  return (
    <PontiveProvider
      appId="app_123"
      domain="/__pontive"                       // the auth proxy, or the auth hostname
      apiBaseUrl="https://api.us.pontive.com"   // the account widgets' gateway
      signinUrl="/sign-in"
      signinRedirectUrl="/app"
      onRedirect={(e) => { e.preventDefault(); router.push(e.detail.url); }}
    >
      <SignedOut><Signin fallback={<Spinner />} /></SignedOut>
      <SignedIn>
        <OrganizationSwitcher onOrganizationChanged={(e) => reload(e.detail.organizationId)} />
        <AccountMenu accountSettingsUrl="/account" />
      </SignedIn>
    </PontiveProvider>
  );
}
```

### `PontiveProvider`

Renders `<pont-provider>` and does the one thing the element can't: it **injects the SDK**.
By default that is `Auth` from `@pontive/oidc-client`, installed with this package, so an app
that imports the same package shares one instance. Pass `sdk` to use another client.

Its props are the element's inputs, as properties: `appId`, `domain` (required), `locales`,
`signinUrl` and `signupUrl` (default `/login` and `/signup`, the server SDKs' paths: the sign-in
widget goes on the first, the sign-up widget on the second, and `<Authenticated>` sends a
signed-out visitor to the first), `invitationUrl`, `signinRedirectUrl`, `continueHereUrl`, `scope`,
`organizationId`, `apiBaseUrl`, `loginHint`, `autoRedirect`, `theme`, `claimUrl` (the development
banner's claim link, which the server sets in keyless mode), `headers`,
`accountClient`, `config` (your own SDK callbacks, chained after the provider's; never call
`Auth.configure()` yourself), `sdk`. See pontkit-core `docs/kit/provider.md`.

| Hook / component | |
|---|---|
| `useAuthState()` | `{ isAuthenticated, resolved }`, from `pont-auth-changed` (seeded from `.auth`) |
| `useSession()` | the last `pont-session-changed` (`{ reason, source, isAuthenticated, organizationId }`), or null |
| `useSdk()` | the injected SDK |
| `useSignInWithRedirect()` | a function that signs in on the instance's hosted page and back, for a public app (see below) |
| `useAccountClient()` | the account client the widgets use (`effectiveAccountClient`), or undefined until the SDK is configured; for the calls an app makes beside them, such as `listBillingAccounts()` and `listMyContracts()` to choose between `Checkout` and `BillingPortal` |
| `SignedIn`, `SignedOut`, `AuthResolved` | branch on `useAuthState()`; nothing until `resolved` (or `fallback`) |
| `Authenticated` | children for a signed-in user; others go to `redirectUrl` or the provider's `signinUrl` (`onRedirect` for a router) |

These are React components, not wrappers over `<pont-signed-in>` / `<pont-signed-out>`:
those detach their children, which React must keep owning.

### Sign-in by redirect

A public app can send the user to the instance's hosted sign-in page instead of showing the
widget. The SDK runs the authorization code flow with PKCE, `state` and `nonce`, and the
provider finishes the sign-in when the hosted page sends the browser back, then goes to
`returnTo`:

```tsx
const signInWithRedirect = useSignInWithRedirect();

<button onClick={() => signInWithRedirect({ returnTo: "/account" })}>Sign in</button>
```

It takes `returnTo` (a path on this origin; by default the page that started it), `loginHint`,
`organizationId`, `prompt` (`login` asks for credentials again, `create` opens sign-up) and
`scope`. The hosted page sends the browser back to the app's root, `https://your.app/`, which
must be one of the app's redirect URIs with its slash; pass `config={{ redirectUri }}` for
another. It needs `@pontive/oidc-client` 1.17.5 or later, and it is not offered in server mode
(link to your server's login route) or in an app builder's preview.

### Widgets and their events

`Signin`, `Signup`, `Invitation`, `Consent`, `AccountMenu`, `OrganizationSwitcher`,
`AccountSettings`, `MemberManagement`, `Approvals`, `Approval`, `Checkout`, `BillingPortal`, `PricingTable`.
`Approvals` is the signed-in user's inbox of agent approval requests and `Approval` one request to
approve or deny (pontkit-core 1.116.0+, `docs/kit/approvals.md` and `docs/kit/approval.md`;
pontive-spec 51 §11): they need `pontive:me:read`, and `pontive:me:manage` to decide; inside an
app give `Approval` `source="account"`, and handle `onApprovalReauthenticate`, since deciding needs a
recent sign-in. The two billing widgets are
beta: they need the instance's `billing` capability, the `pontive:billing:read` and
`pontive:billing:pay` scopes and refresh tokens (pontkit-core `docs/kit/checkout.md` and
`docs/kit/billing-portal.md`). `PricingTable` is beta too and needs the capability, but no
sign-in, no scope and no `PontiveProvider`: it reads the instance's public plans with `instanceId` and
`region` or `apiBaseUrl`, and inside a `PontiveProvider` takes its `apiBaseUrl`
(pontkit-core `docs/kit/pricing-table.md`; billing-svc P130). `Checkout` and `BillingPortal` take
`layout="page"` to lay the widget out as a whole page, as the hosted checkout and portal on the
billing host do (`BillingLayout`, default `embedded`; billing-svc P142). Props are assigned as element properties once the
element is defined. `fallback` (a placeholder until the first screen) is offered only by the
flow widgets (`Signin`, `Signup`, `Invitation`), the elements that honour `[part="fallback"]`.

Every `pont-*` event an element fires is a callback prop: drop `pont-`, camel-case, prefix
`on`. **The callback gets the event itself**, so `event.detail` is the payload and a cancelable
event can be cancelled with `event.preventDefault()`.

| Element | Event | Prop | Cancel it to |
|---|---|---|---|
| provider | `pont-auth-changed` | `onAuthChanged` | |
| | `pont-locale-changed` | `onLocaleChanged` | |
| | `pont-session-changed` | `onSessionChanged` | |
| | `pont-redirect` | `onRedirect` | navigate with your router |
| signin, signup, invitation | `pont-flow-response` | `onFlowResponse` | |
| account menu | `pont-account-settings` | `onAccountSettings` | navigate yourself |
| | `pont-logout` | `onLogout` | sign out yourself |
| | `pont-menu-item-click` | `onMenuItemClick` | stop the item's own action |
| | `pont-open-change` | `onOpenChange` | keep the menu as it is |
| organization switcher | `pont-organization-changed` | `onOrganizationChanged` | |
| | `pont-organization-switch-failed` | `onOrganizationSwitchFailed` | |
| | `pont-open-change` | `onOpenChange` | |
| account settings | `pont-profile-updated` | `onProfileUpdated` | |
| | `pont-authorized-app-revoked` | `onAuthorizedAppRevoked` | |
| | `pont-open-change` | `onOpenChange` | |
| member management | `pont-members-invited` | `onMembersInvited` | |
| | `pont-member-roles-updated` | `onMemberRolesUpdated` | |
| | `pont-member-removed` | `onMemberRemoved` | |
| | `pont-invitation-resent` | `onInvitationResent` | |
| | `pont-invitation-revoked` | `onInvitationRevoked` | |
| checkout | `pont-checkout-completed` | `onCheckoutCompleted` | stay on the page or route yourself |
| | `pont-checkout-canceled` | `onCheckoutCanceled` | handle Cancel yourself |
| approvals | `pont-approval-open` | `onApprovalOpen` | show the request yourself |
| approval | `pont-approval-reauthenticate` | `onApprovalReauthenticate` | |
| | `pont-approval-decided` | `onApprovalDecided` | |
| billing portal | `pont-billing-contract-changed` | `onBillingContractChanged` | |
| | `pont-billing-contract-canceled` | `onBillingContractCanceled` | |
| | `pont-billing-cancellation-withdrawn` | `onBillingCancellationWithdrawn` | |
| | `pont-billing-invoice-paid` | `onBillingInvoicePaid` | |
| | `pont-billing-payment-method-added` | `onBillingPaymentMethodAdded` | |
| | `pont-billing-payment-method-default-changed` | `onBillingPaymentMethodDefaultChanged` | |
| | `pont-billing-payment-method-removed` | `onBillingPaymentMethodRemoved` | |
| | `pont-billing-topped-up` | `onBillingToppedUp` | |
| | `pont-billing-auto-top-up-changed` | `onBillingAutoTopUpChanged` | |
| | `pont-billing-add-on-changed` | `onBillingAddOnChanged` | |
| | `pont-billing-budget-set` | `onBillingBudgetSet` | |
| | `pont-billing-budget-removed` | `onBillingBudgetRemoved` | |
| | `pont-billing-details-changed` | `onBillingDetailsChanged` | |
| pricing table | `pont-pricing-table-select` | `onPricingTableSelect` | stop the plan's link and start checkout yourself |

Note the switcher's prop is `onOrganizationSwitchFailed` (the event's name), called with the
event. The element also has an `onSwitchFailed` / `onOrganizationChanged` *property* taking
the detail; the binding listens for the events instead and never sets those properties.

## Next.js

`@pontive/nextjs` re-exports `@pontive/react`, as a client boundary: its entry starts with
`"use client"`, so its components render straight from a Server Component, as client
components, with no wrapper file. They server-render safely: the tags go out empty and upgrade
when the bundle loads.

Its `PontiveProvider` also passes the App Router to the SDK (`config.navigate`, `@pontive/oidc-client`
1.13.0), so "Sign up" on the sign-in page and "Sign in" on the sign-up page are a route change, not
a page load, and so are Back and Forward between them. Nothing to set up; an app's own
`config.navigate` wins, and outside the App Router the switch loads the page. A React app with a
router of its own passes it the same way: `config={{ navigate: (path) => navigate(path) }}`.

In the root layout, wrap the page in `pontive.Provider` (`@pontive/nextjs/server`'s
`pontiveAuth()`), which gives the `PontiveProvider` its `appId`, `domain` and `claimUrl` from the
server ([the environment variables](keyless.md#the-variables)): the client id then never needs
a `NEXT_PUBLIC_` copy, and in keyless mode the development banner's **Claim it** goes to the
app's claim route. The layout does not wait for them
([the provider's props](server-sessions.md#the-providers-props)).

`domain="/__pontive"` goes through the auth proxy (`createAuthProxy`), which forwards
`/v1/frontend`, `/v1/me` and `/oauth2`, so the provider's `runtime-config`, `widget-messages`
and `theme` reads, and the signed-in user's own `/v1/me` calls (profile, sessions,
memberships, billing), go through it too. **Organization management does not**: `apiBaseUrl`
must be the absolute regional API URL (`https://api.us.pontive.com`, whose routes are under
`/v1`; the default account client refuses anything else), read for example from a
`NEXT_PUBLIC_` variable.

## Vue

`@pontive/vue` installs with `createPontive()` and gives each element a component:
`<PontiveProvider>`, `<Signin>`, `<Signup>`, `<AccountMenu>`, `<OrganizationSwitcher>`,
`<MemberManagement>` and the rest, with `<SignedIn>`, `<SignedOut>` and `<AuthResolved>`
([quickstart](https://www.pontive.com/docs/quickstart/vue)).

```ts
// main.ts: before the router
app.use(createPontive({ domain: "/__pontive", appId: import.meta.env.PONTIVE_CLIENT_ID }));
app.use(router);
```

```vue
<!-- App.vue: once, around the router's view -->
<PontiveProvider>
  <RouterView />
</PontiveProvider>
```

`createPontive()` takes the provider's props (`appId`, `domain`, `api`, `theme`, …) and
`<PontiveProvider>` hands the element `@pontive/oidc-client`'s SDK. With Vue Router installed,
the provider's navigations (on from the sign-in page, between sign-in and sign-up) are route
changes. A component's inputs are props, objects and arrays included, assigned to the element as
properties once it is defined; its events are listeners, `@organization-changed` for
`pont-organization-changed`.

```vue
<script setup lang="ts">
import { AccountMenu, useAuth } from "@pontive/vue";

const { isSignedIn, user, getToken } = useAuth();
</script>
```

`useAuth()` gives `isLoaded`, `isSignedIn`, `user` and `organization`, reactive, with
`getToken()`, `signOut()` and `signInWithRedirect()`, which signs in on the instance's hosted page
and back, as React's [`useSignInWithRedirect()`](#sign-in-by-redirect) does. `requireAuth()` is a Vue Router guard: a signed-out visitor goes to
`/login?redirect_url=…` and comes back after signing in.

```ts
{ path: "/", component: HomeView, beforeEnter: requireAuth() }
```

## Nuxt

`@pontive/nuxt` is one module: `modules: ['@pontive/nuxt']` in `nuxt.config.ts`
([quickstart](https://www.pontive.com/docs/quickstart/nuxt)). Your server keeps the session in a sealed cookie and the
browser holds no token. The module adds the sign-in routes under `/api/auth`, a server middleware
that keeps each request's session fresh, and `@pontive/vue` on the page, set up from the server's
session so the server's render and the browser's agree. `useAuth()`, `<PontiveProvider>`,
`<SignedIn>`, `<SignedOut>` and a component for each element (`<Signin>`, `<AccountMenu>`,
`<OrganizationSwitcher>`, `<MemberManagement>` and the rest) are imported automatically.

```ts
// server/api/orders.get.ts
import { requireSession } from "@pontive/nuxt/server";

export default defineEventHandler((event) => {
  const session = requireSession(event); // a 401 when no one is signed in
  return listOrders(session.user.id);
});
```

`getSession(event)` gives the session or null. A page only signed-in users see names the module's
route middleware, and a signed-out visitor signs in first and comes back:

```ts
definePageMeta({ middleware: "pontive-auth" });
```

Its options go under `pontive` in `nuxt.config.ts`: `basePath` (`/api/auth`), `signInPath` and
`signUpPath` (your own pages with `<Signin>` and `<Signup>`; without them, Pontive's hosted page),
`afterSignInPath` and `afterSignOutPath` (`/`), and `api` (`{ resource, scopes }`, `resource`
defaulting to `PONTIVE_API_IDENTIFIER`), which makes the session's `accessToken` your API's. It reads
the `PONTIVE_*` variables; Nuxt's `NUXT_PONTIVE_*` win where set. Nuxt loads `.env` in development and
`nuxt preview`; in production, set them in your host's environment.

## TanStack Start

`@pontive/tanstack-start` keeps the session in a sealed cookie on your server, and the browser
holds no token ([quickstart](https://www.pontive.com/docs/quickstart/tanstack-start)). `pontiveMiddleware()` goes in
`src/start.ts`'s `requestMiddleware`, beside Start's own server-function check, which a
`createStart()` of your own turns off:

```ts
// src/start.ts
import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { pontiveMiddleware } from "@pontive/tanstack-start/server";

export const startInstance = createStart(() => ({
  requestMiddleware: [
    createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }),
    pontiveMiddleware(),
  ],
}));
```

It serves the sign-in routes under `/api/auth` and keeps each request's session fresh. The root route
loads `getPontive()`, a server function, into every route's context and hands it to
`<PontiveProvider>`, so a route knows who is signed in on the server and in the browser alike:

```tsx
// src/routes/__root.tsx
export const Route = createRootRoute({
  beforeLoad: async () => ({ pontive: await getPontive() }),
  component: () => (
    <PontiveProvider {...Route.useRouteContext().pontive}>
      <Outlet />
    </PontiveProvider>
  ),
});
```

The package re-exports `@pontive/react`, and its `PontiveProvider` passes the router to the SDK, so
the switch between sign-in and sign-up is a route change. `requireAuth()` is a route's `beforeLoad`
that sends a signed-out visitor to sign in and back. It decides what the page shows; a server
function that reads private data checks the session itself, with `sessionMiddleware` (its handler gets
`context.session`, and a signed-out caller is refused) or `requireSession()`. `getSession()` gives
the session or null, in a server route's handler too.

```ts
export const getOrders = createServerFn()
  .middleware([sessionMiddleware])
  .handler(({ context }) => listOrders(context.session.user.id));
```

`pontiveMiddleware()` takes `basePath`, `signInPath`, `signUpPath`, `afterSignInPath`,
`afterSignOutPath` and `api` as the Nuxt module does, and reads the `PONTIVE_*` variables on the first
request. Start loads `.env.local` and `.env` in development and `vite preview`; in production, set
them in your host's environment.

## React Router

`@pontive/react-router` is for React Router 8 in framework mode: it keeps the session in a sealed
cookie on your server, and the browser holds no token ([quickstart](https://www.pontive.com/docs/quickstart/react-router)).
`pontiveMiddleware()` is the root route's middleware, and the root loader hands `getPontive()` to
`<PontiveProvider>`, so a page knows who is signed in on the server and in the browser alike:

```tsx
// app/root.tsx
import { PontiveProvider } from "@pontive/react-router";
import { getPontive, pontiveMiddleware } from "@pontive/react-router/server";

export const middleware: Route.MiddlewareFunction[] = [pontiveMiddleware()];

export async function loader({ context }: Route.LoaderArgs) {
  return { pontive: await getPontive(context) };
}

export default function App({ loaderData }: Route.ComponentProps) {
  return (
    <PontiveProvider {...loaderData.pontive}>
      <Outlet />
    </PontiveProvider>
  );
}
```

The sign-in routes under `/api/auth` are a resource route of their own, since a root middleware runs
only for a URL a route matches: `route("api/auth/*", "routes/auth.ts")` in `app/routes.ts`, with
`handleAuth` as that route's loader and action:

```ts
// app/routes/auth.ts
import { handleAuth } from "@pontive/react-router/server";

export const loader = handleAuth;
export const action = handleAuth;
```

The package re-exports `@pontive/react`, and its `PontiveProvider` passes the router to the SDK, so
the switch between sign-in and sign-up is a route change. Loaders and actions read the session from
their `context`: `getSession(context)` gives it or null, `requireSession(context)` refuses a
signed-out request with a 401, and `requireAuth(args)` in a page's loader sends a signed-out visitor
to sign in and back. It belongs in the loader, not a middleware: a client-side navigation reaches the
server only for a route with a loader. A loader returns what the page shows (`session.user`), never
the session, which holds the access token.

```ts
export async function loader(args: Route.LoaderArgs) {
  const session = requireAuth(args);
  return { orders: await listOrders(session.user.id) };
}
```

`pontiveMiddleware()` takes `basePath`, `signInPath`, `signUpPath`, `afterSignInPath`,
`afterSignOutPath` and `api` as the Nuxt module does, and reads the `PONTIVE_*` variables on the first
request. `react-router dev` loads `.env` and `.env.local`; `react-router-serve` loads neither, so in
production set them in your host's environment.

## How the bindings are made

`tools/gen-wrappers` reads core's manifest (`@pontive/pontkit-core/custom-elements.json`). Which
elements are wrapped, and under what names, is `WRAPPED` in `tools/gen-wrappers/elements.config.mjs`:
the app-facing ones only, not the `pont-prim-*` primitives nor the render-spec elements.
Generated: `packages/react/src/elements.generated.ts` (the wrappers and their `…Events` props,
from the manifest's events) and `packages/vue/src/elements.generated.ts`. Hand-written: the props
(`packages/react/src/types.ts`), `PontiveProvider`, the hooks and the control components
(`packages/react/src/provider.ts`). `npm run gen:check` fails CI when the output drifts from the
installed core.
