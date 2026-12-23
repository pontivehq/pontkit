# Server-side sessions

For an app whose server needs to know who is signed in, or call APIs as them:
server components, route handlers, server actions. Your code asks for the
session and gets one; the SDK decides how it is kept, from one thing — whether
you give it a client secret.

| Your app | Configure | Who signs in and refreshes | What the server reads |
| --- | --- | --- | --- |
| Single-page or native app | no client secret | the browser SDK | the access token cookie the auth server keeps current |
| Web app | `clientSecret` + `sessionSecret` | the SDK, on your server | an encrypted session cookie it keeps |

An app's type decides which: a web app is a confidential client, whose client
secret the dashboard creates with it, and a single-page or native app is a
public one, which has no secret to keep.

Either way `auth()` returns the same session, and either way exactly one thing
spends the refresh token, so refresh-token rotation never signs anyone out.

Every field falls back to its environment variable when you don't pass it:
`PONTIVE_ISSUER`, `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET`,
`PONTIVE_SESSION_SECRET`. In development with no issuer at all, the SDK runs in
**keyless mode**: it creates an unclaimed development instance for you on the
first request. See [environment variables and keyless mode](keyless.md).

## Browser-SDK apps

The widgets sign the user in and the browser refreshes, as they always have.
What this adds is the server's view of that session. It needs the auth proxy
(see [auth-proxy.md](auth-proxy.md)): through it the auth server's cookies are
first-party on your origin, including an HttpOnly `__Host-pontive_access`
holding the current access token.

```ts
// lib/pontive.ts
import { pontiveAuth } from "@pontive/nextjs/server";

// PONTIVE_ISSUER (your auth domain) and PONTIVE_CLIENT_ID (the app's id) from the environment.
export const pontive = pontiveAuth({
  // authPath: "/__pontive",                    // where the auth proxy is mounted
});
```

```ts
// proxy.ts (middleware.ts before Next 16)
import type { NextRequest } from "next/server";
import { pontive } from "@/lib/pontive";

export function proxy(req: NextRequest) {
  return pontive.middleware(req);
}
```

`pontive.auth()` then verifies the access token cookie and returns the user and
token. The middleware never refreshes: when a signed-in user loads a page after
the access token has lapsed (they came back to a closed tab, say), it sends the
browser through the auth server's session handshake, which renews the cookies
and returns straight to the page. Fetches and client-side navigations are never
redirected; the browser SDK renews the token for those on its own.

## Web apps

```ts
// lib/pontive.ts
import { pontiveAuth } from "@pontive/nextjs/server";

// PONTIVE_ISSUER, PONTIVE_CLIENT_ID, PONTIVE_CLIENT_SECRET and
// PONTIVE_SESSION_SECRET (32+ random characters) from the environment.
export const pontive = pontiveAuth({
  baseUrl: process.env.PUBLIC_URL,              // e.g. https://app.acme.com
});
```

```ts
// app/api/auth/[...pontive]/route.ts
import { pontive } from "@/lib/pontive";

export const { GET, POST } = pontive.handlers;
```

```ts
// proxy.ts (middleware.ts before Next 16)
import type { NextRequest } from "next/server";
import { pontive } from "@/lib/pontive";

export function proxy(req: NextRequest) {
  return pontive.middleware(req, (session) => {
    if (!session && !req.nextUrl.pathname.startsWith("/login")) {
      return Response.redirect(new URL(`/api/auth/login?returnTo=${req.nextUrl.pathname}`, req.url));
    }
  });
}
```

```ts
// Anywhere on the server
const session = await pontive.auth();
session?.user.email;
await fetch(api, { headers: { authorization: `Bearer ${session!.accessToken}` } });
```

Register `https://<your origin>/api/auth/callback` as a redirect URI and
`https://<your origin>/` as a post-logout redirect URI on the app: sign-out
lands on the home page (`afterSignOutPath`, default `/`). Sign-in starts at
`/api/auth/login`, sign-out at `/api/auth/logout`.

`/api/auth/login` passes `organization_id`, `login_hint` and `invite_token`
from its own query on to the authorization request, and returns to `returnTo`
(a path on this origin) once signed in. It can be the app's **Sign-in URL**
(`initiate_login_uri`): an invitation's link lands the invitee there with
`invite_token`, and the sign-in page's flow accepts the invitation as they sign
in or sign up.

## What the confidential mode handles for you

- **Refresh.** The middleware refreshes the access token shortly before it
  expires, before anything renders, and hands the refreshed session to the page
  rendered for that same request. `auth()` only ever reads, so it works in a
  server component, where cookies cannot be written.
- **Rotation.** Each refresh spends the refresh token it presents. Concurrent
  requests share one refresh, and a request still holding the old cookie a
  moment later gets the same result instead of spending the old token again. A
  refresh token presented twice is otherwise read as stolen, and signs the user
  out.
- **Several replicas.** Refreshes that race across instances are absorbed by
  the auth server's short reuse grace window; no shared lock is needed.
- **Nothing in the page.** The tokens live only in HttpOnly cookies,
  encrypted with your session secret: the session's, and the refresh token's
  own (`{cookieName}_rt`, bound to the session it was issued to). Page
  JavaScript never sees either. The signed-in widgets get short-lived tokens
  of their own ([below](#the-signed-in-widgets)).
- **Several sign-ins at once.** Each sign-in's transaction (its `state`,
  nonce and PKCE verifier) waits in one encrypted cookie beside the others
  pending in the same browser: up to four, for ten minutes each. A sign-in in
  one tab and a sign-up in another both complete, and so does the flow on
  screen when a start made for another page is never used. The callback ends
  only the one whose `state` it carries. (Two tabs on the same page share the
  auth server's flow for that page, and complete the newer one.)
- **A failed sign-in.** One that ran on your own sign-in page, or in an app
  that names one (`signInPath`), lands there with `?error=<code>`. One that
  went through the hosted page in an app that names none lands on the SDK's
  error page, `<basePath>/error`: it says what to do for that code, shows the
  code, and links Try again to the sign-in route. It never shows the auth
  server's description, which anyone can put in a callback URL; the SDK logs
  it as a warning for you instead.

### Signing in on the app's own pages

Put `<Signin>` and `<Signup>` on your own pages, and they sign users in there
instead of on the hosted sign-in page. Nothing to turn on: rendering the widget
is all it takes. The browser still never holds a token (pontive-spec 52).

```tsx
// app/layout.tsx wraps the page in <pontive.Provider>; app/login/page.tsx:
<Signin />
```

What happens underneath:

- `providerProps()` gives the provider `mode: "server"`, the sign-in and
  sign-up pages (`signInPath`, `signUpPath`), and `domain` the SDK's
  own route (`basePath`, `/api/auth`). The widget reaches the auth server's
  frontend API through that route, so there is no auth proxy to run: the route
  you mounted for sign-in carries it, and keeps your session cookie to itself.
- A flow starts with one request. Its start (`/v1/frontend/authflows/{intent}/start`)
  carries what the sign-in should be (the page to return to, and the page's
  `organization_id`, `login_hint` and `invite_token`); the route answers it
  only for a page on this origin, builds the sign-in's transaction as `login`
  does, pushes the authorization request (`/oauth2/par`) with your client
  secret, and sends the start on bound to it. A request refused as spent is
  pushed again once. The issuer must offer pushed authorization requests;
  without them the start answers `501` (`par_unsupported`). Not on an app
  builder's preview, which signs in through `/api/auth/login`.
- **The first screen comes with the page.** When a browser loads the sign-in
  page (`signInPath`, default `/login`) or the sign-up page (`signUpPath`,
  default `/signup`) and nobody is signed in, the middleware starts that flow
  itself, as the widget would, and sets its cookies on the page's response;
  the widget then shows the first screen without a request of its own. Set
  the two paths to the pages that render `<Signin>` and `<Signup>`;
  `providerProps()` gives the provider the same two as `signinUrl` and
  `signupUrl`. Only a real page load
  starts one (a browser's navigation, never a prefetch, a route change or a
  client that sends no fetch metadata), and not while a flow is already
  running in that browser. If the start fails or takes over two seconds, or
  the page asks for something else, the widget starts the flow as above.
- The completed flow sends the page to `callback` with a one-time code, which
  is redeemed as after the hosted page, and on to the page's `redirect_url` (on
  this origin), else the provider's `signinRedirectUrl`, else `afterSignInPath`.
  Links in the emails a flow sends (verification, magic links) come back
  through the same route.
- `logout` ends such a session by revoking its refresh token at the issuer
  (`/oauth2/revoke`, with the client secret), and does not visit the end-session
  endpoint: no browser holds that session. A hosted sign-in logs out as before.
- "Sign up" on the sign-in page and "Sign in" on the sign-up page go through
  the App Router (the provider passes it to the SDK): a route change, in
  which the other page's widget starts its own flow.
- The provider takes who is signed in from the server (`session`, below), so
  `<SignedIn>` and `<SignedOut>` follow it; still gate pages on the server.
- The app's origin is admitted from its redirect URIs: the callback's origin is
  one of the app's origins. List an origin in the app's allowed origins only
  for a page elsewhere that shows a sign-in widget.
- **The user's address.** Every call the widget makes reaches the auth server
  from your server, so on its own the auth server would see your server's
  outbound address for every user. Its brute-force protection would then block
  all your users at once, and its audit log and session list would show the
  same address for everyone. So the route reads the user's address from
  `X-Forwarded-For` and vouches for it with your client credentials
  (`X-Pontive-Client-IP` and `X-Pontive-Forwarder-Authorization`, pontive-spec
  52 §14.4). It takes the entry `proxyHops` places from the end of that header,
  the way the auth server reads its own: an entry further left was written by
  the client, which could name any address. Set `proxyHops` (or
  `PONTIVE_PROXY_HOPS`) to the number of proxies in front of your server that
  each append to the header: 1, the default, on Vercel or behind one load
  balancer; 2 behind a CDN and a load balancer. Without `X-Forwarded-For` the
  route uses `X-Real-IP`. Whatever the browser sends under these names is
  dropped first, in either mode.

### The signed-in widgets

`<AccountSettings>`, `<OrganizationSwitcher>`, `<MemberManagement>` and the
other signed-in widgets work on the same pages, with the browser still holding
no refresh token (pontive-spec 52 §15). Nothing to set up for the user's own
widgets (profile, sessions, approvals): pass `providerProps()` on whole.

- `providerProps()` reads the request's cookies and gives the provider who is
  signed in and where (`session: { user, organization }`, nothing secret),
  the auth domain (`issuer`), and the region's management API and authz host
  from the instance's runtime config (`apiBaseUrl`, `authzBaseUrl`).
- A widget asks the SDK's route for its token: `POST {basePath}/widget-token`
  with `{ "audience": "me" }` for the user's own `/v1/me`, or
  `"management"` for the management API. The route draws it with the
  session's refresh token, scoped to that one API, and keeps it in a cookie of
  its own on `basePath` until a minute before it expires, so a page load draws
  nothing new. Only a page on your origin, sending the SDK's header, can ask;
  the audience is the route's to map, never the page's. The token goes to the
  page, which calls the auth domain and the management API with it directly.
- A widget that names an organization sends it as `organization_id`, and its
  token acts there while the session stays where it is, so two tabs can each
  work in their own organization. The auth server checks the user can act
  there: `403 not_a_member` otherwise, and the session is unchanged.
- A widget's token is the scopes the session was signed in with, narrowed to
  its API. The default scopes (`openid email profile pontive:me:read
  pontive:me:manage`) cover the user's own widgets, and a new app allows
  them. The member, billing and agent widgets need their own scopes: allow
  them on the app and add them to `scopes`. The widget's setup hint names the
  one missing.
- The organization switcher switches through the switch route, which answers
  it in JSON (`{ organization }`, or `403 not_a_member`), and reloads the page
  in the new organization. A switch, a sign-in and a sign-out drop the
  widgets' tokens.
- A session the auth server no longer accepts answers `401`, with every cookie
  cleared, and the widgets show the user as signed out.

## App builder previews

Lovable, v0, Replit and Bolt show an app's preview inside an iframe on their
own site. Two things change there (pontive-spec 06, *SDK in builder
previews*):

- **Cookies.** The browser withholds a `SameSite=Lax` cookie from a page framed
  on another site, so on a builder preview host (`*.lovable.app`,
  `*.lovableproject.com`, `*.vusercontent.net`, `*.v0.app`,
  `*.webcontainer-api.io`, `*.replit.dev`, …) the SDK writes its own session
  and sign-in cookies `SameSite=None; Secure`. `iframeSafe: true | false`
  overrides the detection (default `"auto"`). They are never `Partitioned`: the
  sign-in runs in a popup, a top-level window, and a partitioned cookie written
  there would be invisible to the framed page.
- **Sign-in.** A redirect would navigate only the frame, and Google and other
  providers refuse to render in one. Open the login route in a popup with
  `?popup=1`; its callback hands the return URL to the frame by `postMessage`
  (to this app's origin only) and closes, and the frame goes there:

  ```ts
  import { openSignInPopup } from "@pontive/oidc-client";

  signInLink.addEventListener("click", async (event) => {
    event.preventDefault();
    location.href = await openSignInPopup("/api/auth/login?popup=1&returnTo=/projects");
  });
  ```

A browser that blocks third-party cookies (Safari, Firefox's partitioning)
still withholds them inside the frame; open the preview in its own tab there.

### The hosted preview callback

A preview's host changes per draft under the builder's shared domain, so its
callback cannot be registered on the app. On a **sandbox instance**, turn
the builder on in the app's **Builder previews** setting (`builder_previews`:
`lovable`, `v0`, `vercel`, `replit`, `bolt`, `codesandbox`; pontive-spec 06,
*Builder previews*). On a preview host of a known builder the SDK then signs
in through the auth domain's hosted preview callback, with nothing to
configure:

- The authorization request's `redirect_uri` is
  `https://<auth domain>/oauth2/preview-callback?origin=<the preview's origin>`,
  which the app admits without registering it. The callback page hands the
  code to the window that opened the sign-in popup, on the preview's origin
  only; the code is never redirected to the builder's shared host.
- That window forwards it to `<basePath>/callback` on its own origin, which
  checks `state` and `iss` and redeems the code on the server with the same
  `redirect_uri` and the PKCE verifier from the sign-in cookie.
- `/api/auth/login` opened as a page — a link, not `openSignInPopup` —
  answers a small page with a **Sign in** button that opens the popup inside
  the click and does the forwarding. `openSignInPopup` from
  `@pontive/oidc-client` does the same for a page that opens the popup itself.

`previewCallback: "never"` keeps the app's own callback, for a preview whose
exact callback is registered; `"always"` uses the hosted one everywhere. A
production instance refuses the setting.

## Claims

`session.claims` is every claim of the session's access token: the standard
ones the fields above are read from, and the ones the app's claims template
adds. A claim is whatever the template wrote, so check its type before using
it:

```ts
const session = await pontive.auth();
const legacy = session?.claims.legacy_user_id;
const userId = typeof legacy === "string" ? legacy : session?.user.id;
```

They are read from the current access token each time, so a refresh brings the
template's latest values. A resource server's verified `Principal` carries the
same `claims`.

## Organizations (B2B)

A session can act in one organization. Its access token then says so (`org_id`)
along with the user's effective `roles` and `permissions` there, which
the auth server re-reads on every refresh, and `session.organization` exposes
them:

```ts
const session = await pontive.auth();
session?.organization; // { id, roles, permissions } | null
```

The user is never asked to pick one. A sign-in starts in the organization the
app names (`/api/auth/login?organization_id=…`, or `organization_id` on
`/authorize`), otherwise in the user's only organization, otherwise in none.
In a B2C app every user has their own organization, so the session is always
in it; `organization` is `null` only while that organization is suspended.

To move a session, send the browser to the switch route. Both modes support it:
a confidential app refreshes into the organization on its server; a browser-SDK
app goes through the auth server's session handshake, so the browser stays the
only thing that spends its refresh token.

```tsx
import { switchOrganizationPath } from "@pontive/nextjs/server";

<a href={switchOrganizationPath("/api/auth", org.id, "/dashboard")}>{org.name}</a>
```

A switch the user cannot make (not a member) returns to `returnTo` with
`?organization_error=not_a_member` and leaves the session exactly as it was.
Asked for JSON (`Accept: application/json`, from a page on your origin), the
route answers instead: `{ organization }`, or the refusal's code
(`403 not_a_member`).

## The provider's props

`pontive.providerProps()` gives the `<PontiveProvider>` what the server knows: `appId`, `domain` (the
SDK's own route for a confidential app, the auth proxy's path for a browser-SDK app) and, in
keyless mode, `claimUrl`. A confidential app also gets `mode: "server"`, and its sign-in and
sign-up pages as `signinUrl` and `signupUrl`
([signing in on the app's own pages](#signing-in-on-the-apps-own-pages)), and what the
signed-in widgets need: `session`, `issuer`, `scope`, `apiBaseUrl` and `authzBaseUrl`
([the signed-in widgets](#the-signed-in-widgets)); `@pontive/nextjs` reads the request's
cookies for `session`, and `@pontive/server`'s `providerProps(cookieHeader)` takes them. The
browser never needs a `NEXT_PUBLIC_` copy of the client id
([the environment variables](keyless.md#the-variables)).

In Next.js, `pontive.Provider` passes them on: wrap the page in it in the root layout.

```tsx
// app/layout.tsx: the scaffold's own, with this around {children}
<body>
  <pontive.Provider>{children}</pontive.Provider>
</body>
```

It is a Server Component that reads nothing itself. It hands `providerProps()`, read for the
request, to the provider as a promise the page does not wait for, so under Cache Components the
layout stays in the static shell and the props stream in behind a `<Suspense>` boundary of its
own. Until they come, the provider holds the kit: nothing upgrades, so no widget acts on props
it does not have, and `<SignedIn>` and `<SignedOut>` show neither side rather than the
signed-out one first. The kit then loads with the runtime config among them, whose files the
server named in the page as soon as it had them. It takes the app's own provider inputs, the
plain ones a Server Component can pass (`theme`, `locales`, `signinRedirectUrl` …).

Read the session in a component inside `<Suspense>` too: `pontive.auth()` reads the request's
cookies, which Cache Components allows only there, and it waits for the request (`io()`) before
it reads the clock for the session's expiry. Next 15 has neither, and needs neither.

```tsx
// app/page.tsx
export default function Home() {
  return (
    <Suspense>
      <Account />
    </Suspense>
  );
}

async function Account() {
  const session = await pontive.auth();
  if (!session) {
    // A form, not a <Link>: a Link would prefetch the route, and each prefetch would start a sign-in.
    return (
      <form action="/api/auth/login">
        <button type="submit">Sign in</button>
      </form>
    );
  }
  return <p>Signed in as {session.user.email}</p>;
}
```

It also carries the instance's runtime config, `runtimeConfig` (pontive-spec 52 §14.5): the
answer of the issuer's `/v1/frontend/runtime-config`, which the server keeps as the issuer's
`Cache-Control` allows (60 seconds fresh, then served for up to 300 more while one read
refreshes it). With it the page asks for nothing before the kit loads: the provider names the
kit's module, stylesheet and theme in the page's head when rendered on the server, the loader
takes the release from it, and pontkit-core's provider takes the instance's branding and
settings from it. Nothing to set up: pass the props on whole. A page waits for the read only
while the server has no copy, and at most 150 ms; past that, or when the issuer can't answer,
the props leave it out and the page reads it itself, as before.

## Express

`@pontive/server/express` is the same for Express 5 (and plain Node `http`):

```js
// server.js ("type": "module" in package.json)
import express from "express";
import { createServerAuth } from "@pontive/server";
import { getSession, pontiveRoutes, pontiveSession, requireSession } from "@pontive/server/express";

process.loadEnvFile(".env.local");
const pontive = createServerAuth(); // the PONTIVE_* variables

const app = express();
app.use(pontiveRoutes(pontive));  // /api/auth/login, /callback, /logout …: before any body parser
app.use(pontiveSession(pontive)); // refreshes the session ahead of your routes

app.get("/", (req, res) => {
  const session = getSession(req); // the session, or null
});
app.get("/account", requireSession(), (req, res) => {
  // signed in only: a page load is sent to sign in and back, anything else gets a 401
});
```

Sign out with a form that POSTs to `/api/auth/logout`. The same entry exports
the resource server's middleware (`requireBearer` and the rest), for an API
the app serves.

## Other frameworks

`@pontive/server` is the same thing on plain Web `Request`/`Response`:
`createServerAuth(config)` returns `handle(request)` for the sign-in routes,
`getSession(cookieHeader)`, `refresh(request)` for whatever runs before
your handlers, and `providerProps()`. The same environment fallback and keyless
mode apply.
