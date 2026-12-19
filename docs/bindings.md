# The framework bindings

The bindings wrap `@pontive/pontkit-core`'s elements (`pont-*`), which the loader fetches from the
CDN at the release the platform decides.

| Package | What |
|---|---|
| `@pontive/react` | `PontiveProvider`, the hooks and control components, the widget wrappers |
| `@pontive/nextjs` | `.` re-exports `@pontive/react`; `./server` is the auth proxy and server sessions |
| `@pontive/vue` | the loader plugin, `isPontElement`, `PONT_ELEMENTS` and the element types |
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
| `useAccountClient()` | the account client the widgets use (`effectiveAccountClient`), or undefined until the SDK is configured; for the calls an app makes beside them, such as `listBillingAccounts()` and `listMyContracts()` to choose between `Checkout` and `BillingPortal` |
| `SignedIn`, `SignedOut`, `AuthResolved` | branch on `useAuthState()`; nothing until `resolved` (or `fallback`) |
| `Authenticated` | children for a signed-in user; others go to `redirectUrl` or the provider's `signinUrl` (`onRedirect` for a router) |

These are React components, not wrappers over `<pont-signed-in>` / `<pont-signed-out>`:
those detach their children, which React must keep owning.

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

Vue needs no wrappers: it mounts custom elements and passes properties and listens for events
itself. Tell the compiler to leave the tags alone, and set the provider's SDK:

```ts
import { createApp } from "vue";
import PontKit, { isPontElement } from "@pontive/vue";

app.config.compilerOptions.isCustomElement = isPontElement; // every pont-* tag
app.use(PontKit);
```

```vue
<pont-provider ref="provider" app-id="app_123" domain="/__pontive">
  <pont-account-menu @pont-logout="onLogout" />
</pont-provider>
<!-- onMounted: provider.value.sdk = Auth   (import { Auth } from "@pontive/oidc-client") -->
```

## How the bindings are made

`tools/gen-wrappers` reads core's manifest (`@pontive/pontkit-core/custom-elements.json`). Which
elements are wrapped, and under what names, is `WRAPPED` in `tools/gen-wrappers/elements.config.mjs`:
the app-facing ones only, not the `pont-prim-*` primitives nor the render-spec elements.
Generated: `packages/react/src/elements.generated.ts` (the wrappers and their `…Events` props,
from the manifest's events) and `packages/vue/src/elements.generated.ts`. Hand-written: the props
(`packages/react/src/types.ts`), `PontiveProvider`, the hooks and the control components
(`packages/react/src/provider.ts`). `npm run gen:check` fails CI when the output drifts from the
installed core.
