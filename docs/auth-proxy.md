# Proxying the auth endpoints under your own origin

A browser treats a cookie as first-party only when it comes from the origin the
page is on. An app on `app.acme.com` talking to an auth server on another
hostname is cross-site, so the refresh cookie is a third-party cookie — blocked
outright in Safari, and on borrowed time everywhere else.

There are two ways to stop being cross-site. Put the auth server on a hostname
under your own domain (a CNAME, and the certificate that goes with it), or proxy
its endpoints under the origin your app is already served from. This is the
second. It needs no DNS record, no certificate and no verification step, and it
is configured where the app is configured.

## The two halves

**Route two prefixes to the auth server** — `/auth/v1` and `/oauth2`, under a
base path of your choosing:

```
https://app.acme.com/__auth/oauth2/token  →  https://<auth-host>/oauth2/token
```

**Point the SDK at the base path** instead of the auth hostname:

```ts
<Provider env={{ domain: "/__auth", appId, signinUrl, signupUrl }} />
```

Those two values have to agree, and `@saasbase-io/core-elements/proxy` exists so
that they are derived from one place rather than typed twice.

## Vite

Vite has a proxy of its own; what it does not have is the two prefixes and
`changeOrigin`.

```ts
// vite.config.ts
import { viteAuthProxy } from "@saasbase-io/core-elements/proxy";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");

  return {
    server: { proxy: viteAuthProxy({ authHost: env.VITE_SB_AUTH_DOMAIN }) },
  };
});
```

Then set `VITE_SB_AUTH_DOMAIN` to the auth hostname for the proxy, and the SDK's
`domain` to `/__auth`.

Worth doing even where the browser tolerates the cross-site setup: a dev server
that proxies is rehearsing the topology production runs on, and one that does not
is testing a configuration no user will ever have. It is also the only way an
embedded sign-in flow works in Safari.

## Next.js

A rewrite is enough, and is the first thing to reach for — a rewrite to an
external destination sends the destination's Host upstream, which is what the
auth server needs, so there is no header to configure.

```js
// next.config.js
const { authProxyRewrites } = require("@saasbase-io/core-elements/proxy");

module.exports = {
  rewrites: async () => authProxyRewrites({ authHost: process.env.SB_AUTH_DOMAIN }),
};
```

Middleware is for when something has to happen on the way through — a client IP
to resolve, a path decided at runtime:

```ts
// middleware.ts
import { createAuthProxy } from "@saasbase-io/core-elements/proxy";
import { NextResponse } from "next/server";

const authProxy = createAuthProxy({ authHost: process.env.SB_AUTH_DOMAIN! });

export function middleware(request: Request) {
  return authProxy.handles(request) ? authProxy.forward(request) : NextResponse.next();
}

export const config = { matcher: authProxy.matcher };
```

## Anywhere else `Request` and `Response` run

`createAuthProxy` is a plain Web-standard handler — Cloudflare Workers, Hono,
Deno, Bun, a Next route handler:

```ts
export default {
  fetch: (request: Request) =>
    authProxy.handles(request) ? authProxy.forward(request) : serveTheApp(request),
};
```

## A static host with no runtime

An SPA on S3 or GitHub Pages has nowhere to run a handler, so the rewrite has to
come from whatever sits in front of it. On CloudFront that is a second origin
pointing at the auth host, with a behaviour per prefix, `CachingDisabled`, and an
origin request policy that forwards all cookies. CloudFront sends the origin's
own Host by default, which is what you want.

If the app is served under a subpath, the cheapest arrangement is to give the
auth endpoints the distribution root — behaviours on `/auth/v1/*` and `/oauth2/*`
with `basePath: "/"` and the SDK's `domain` set to `"/"` — because then nothing
has to rewrite the URI. Any other base path needs a CloudFront Function to strip
it, since `Origin path` prepends rather than removes.

GitHub Pages can do none of this. Use a hostname.

## What the proxy must not do

Each of these fails silently — the requests still work, the session just does not
persist:

- **Do not rewrite `Set-Cookie`.** The server writes it with no `Domain`, which
  is what makes it host-only on your origin. Scoping or renaming it undoes the
  whole exercise.
- **Do not fold repeated `Set-Cookie` headers into one.** A cookie carrying an
  `Expires` date contains a comma, so the fold produces something the browser
  cannot parse. `createAuthProxy` uses `getSetCookie` for this reason.
- **Do not send your own Host upstream.** The auth server resolves which project
  it is answering as from `Host`. Your hostname arrives as "no such project" and
  the symptom is a CORS refusal and an empty issuer.
- **Do not overwrite `X-Forwarded-For` with the immediate peer.** That forwards
  the address of whatever CDN is in front of you, so every user upstream looks
  like one client.
- **Do not cache, and do not follow redirects on the browser's behalf.**

## What is deliberately not proxied

Only the endpoints the browser calls with `fetch`. `/authorize`, the hosted
sign-in page and a redirect-mode `/end_session` are top-level navigations, and a
`SameSite=Lax` cookie is sent on those from any origin — so proxying them buys
nothing, and would break: the authorization server builds those URLs on its own
hostname, so the browser leaves the proxy at the first redirect regardless.

`/me/*` is also not proxied. Those routes authenticate from the session cookie on
the host that served the top-level flow, which is not this origin.
