# pont2 bindings (`/pont2`)

pont2 is the rebuild of the PontKit elements (`pont2-*` tags) that replaces the legacy kit
(`pont-*`). The CDN bundle registers both, so the bindings carry both, side by side:

| Package | Legacy (`pont-*`) | pont2 (`pont2-*`) |
|---|---|---|
| `@pontive/pontkit-react` | `.` | **`./pont2`** |
| `@pontive/pontkit-nextjs` | `.` (re-exports react), `./server` | **`./pont2`** (re-exports `@pontive/pontkit-react/pont2`); `./server` serves both |
| `@pontive/pontkit-vue` | `PONT_ELEMENTS`, types | `PONT2_ELEMENTS`, `isPont2Element`, types; `isPontElement` accepts every `pont2-*` tag |
| `@pontive/pontkit-loader` | unchanged: one bundle, both kits | |

At the kit's final cut-over (pontkit-core migration stage S7) pont2 is renamed `pont-`, the
legacy entries are deleted and `/pont2` becomes the root, in bindings 2.0.0. Until then
everything here is additive.

**One provider per page.** `<Provider>` (root) and `<Pont2Provider>` (`/pont2`) configure the
same `Auth`, and each `configure()` replaces the other's. Mount one. Both warn when they find
the other.

## React

```tsx
import {
  Pont2Provider, SignedIn, SignedOut, Signin, AccountMenu,
  OrganizationSwitcher, usePont2Auth,
} from "@pontive/pontkit-react/pont2";

export function App() {
  return (
    <Pont2Provider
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
    </Pont2Provider>
  );
}
```

### `Pont2Provider`

Renders `<pont2-provider>` and does the one thing the element can't: it **injects the SDK**.
By default that is the `Auth` the loaded bundle carries (`window.__pontCoreSdk.Auth`), so the
SDK release is the one the platform picked with the elements and there is one copy on the
page. Pass `sdk={Auth}` (from `@pontive/oidc-client`) to use your own.

Its props are the element's inputs, as properties: `appId`, `domain` (required), `locales`,
`signinUrl`, `signupUrl`, `invitationUrl`, `signinRedirectUrl`, `continueHereUrl`, `scope`,
`organizationId`, `apiBaseUrl`, `loginHint`, `autoRedirect`, `theme`, `headers`,
`accountClient`, `config` (your own SDK callbacks, chained after the provider's; never call
`Auth.configure()` yourself), `sdk`. See pontkit-core `pont2/docs/kit/provider.md`.

| Hook / component | |
|---|---|
| `usePont2Auth()` | `{ isAuthenticated, resolved }`, from `pont2-auth-changed` (seeded from `.auth`) |
| `usePont2Session()` | the last `pont2-session-changed` (`{ reason, source, isAuthenticated, organizationId }`), or null |
| `usePont2Sdk()` | the injected SDK (null until the bundle has loaded) |
| `SignedIn`, `SignedOut`, `AuthResolved` | branch on `usePont2Auth()`; nothing until `resolved` (or `fallback`) |
| `Authenticated` | children for a signed-in user; others go to `redirectUrl` or the provider's `signinUrl` (`onRedirect` for a router) |

These are React components, not wrappers over `<pont2-signed-in>` / `<pont2-signed-out>`:
those detach their children, which React must keep owning. They read the `Pont2Provider`'s
context, not the legacy `<Provider>`'s: import them from `/pont2`.

### Widgets and their events

`Signin`, `Signup`, `Invitation`, `Consent`, `AccountMenu`, `OrganizationSwitcher`,
`AccountSettings`, `MemberManagement`. Props are assigned as element properties once the
element is defined. `fallback` (a placeholder until the first screen) is offered only by the
flow widgets (`Signin`, `Signup`, `Invitation`), the elements that honour `[part="fallback"]`.

Every `pont2-*` event an element fires is a callback prop: drop `pont2-`, camel-case, prefix
`on`. **The callback gets the event itself**, so `event.detail` is the payload and a cancelable
event can be cancelled with `event.preventDefault()`.

| Element | Event | Prop | Cancel it to |
|---|---|---|---|
| provider | `pont2-auth-changed` | `onAuthChanged` | |
| | `pont2-locale-changed` | `onLocaleChanged` | |
| | `pont2-session-changed` | `onSessionChanged` | |
| | `pont2-redirect` | `onRedirect` | navigate with your router |
| signin, signup, invitation | `pont2-flow-response` | `onFlowResponse` | |
| account menu | `pont2-account-settings` | `onAccountSettings` | navigate yourself |
| | `pont2-logout` | `onLogout` | sign out yourself |
| | `pont2-menu-item-click` | `onMenuItemClick` | stop the item's own action |
| | `pont2-open-change` | `onOpenChange` | keep the menu as it is |
| organization switcher | `pont2-organization-changed` | `onOrganizationChanged` | |
| | `pont2-organization-switch-failed` | `onOrganizationSwitchFailed` | |
| | `pont2-open-change` | `onOpenChange` | |
| account settings | `pont2-profile-updated` | `onProfileUpdated` | |
| | `pont2-open-change` | `onOpenChange` | |
| member management | `pont2-members-invited` | `onMembersInvited` | |
| | `pont2-member-roles-updated` | `onMemberRolesUpdated` | |
| | `pont2-member-removed` | `onMemberRemoved` | |
| | `pont2-invitation-resent` | `onInvitationResent` | |
| | `pont2-invitation-revoked` | `onInvitationRevoked` | |

Note the switcher's prop is `onOrganizationSwitchFailed` (the event's name), called with the
event. The element also has an `onSwitchFailed` / `onOrganizationChanged` *property* taking
the detail; the binding listens for the events instead and never sets those properties.

## Next.js

`@pontive/pontkit-nextjs/pont2` is `@pontive/pontkit-react/pont2`. As at the root, the
components use hooks, so mount them from a client component (`"use client"`). They import and
server-render safely: the tags go out empty and upgrade when the bundle loads.

`domain="/__pontive"` goes through the auth proxy (`createAuthProxy`), which forwards
`/auth/v1` and `/oauth2`, so the provider's `runtime-config`, `widget-messages` and
`theme.css` reads go through it too. **The account widgets' API does not**: `apiBaseUrl` must
be the absolute regional gateway URL (`https://api.us.pontive.com`; the default account
client refuses anything else), read for example from a `NEXT_PUBLIC_` variable.

## Vue

Vue needs no wrappers: it mounts custom elements and passes properties and listens for events
itself. Tell the compiler to leave the tags alone, and set the provider's SDK:

```ts
import { createApp } from "vue";
import PontKit, { isPontElement } from "@pontive/pontkit-vue";

app.config.compilerOptions.isCustomElement = isPontElement; // legacy tags and every pont2-* tag
app.use(PontKit);
```

```vue
<pont2-provider ref="provider" app-id="app_123" domain="/__pontive">
  <pont2-account-menu @pont2-logout="onLogout" />
</pont2-provider>
<!-- onMounted: provider.value.sdk = (await loadWebComponents()).Auth -->
```

## How the bindings are made

`tools/gen-wrappers` reads both of core's manifests through its `exports`
(`@pontive/pontkit-core/custom-elements.json`, `@pontive/pontkit-core/pont2/custom-elements.json`).
Which pont2 elements are wrapped, and under what names, is `PONT2_WRAPPED` in
`tools/gen-wrappers/elements.config.mjs`: the app-facing ones only, not the `pont2-prim-*`
primitives nor the render-spec elements. Generated: `packages/react/src/pont2/elements.generated.ts`
(the wrappers and their `…Events` props, from the manifest's events) and
`packages/vue/src/pont2.generated.ts`. Hand-written: the props (`packages/react/src/pont2/types.ts`),
`Pont2Provider`, the hooks and the control components (`packages/react/src/pont2/provider.ts`).
`npm run gen:check` fails CI when the output drifts from the installed core.
