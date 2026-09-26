# Server-side sessions

For an app whose server needs to know who is signed in, or call APIs as them:
server components, route handlers, server actions. The SDK signs the user in,
keeps the session in an encrypted cookie, and keeps its access token current.
Your code asks for the session and gets one.

This is for an app registered in **oauth mode as a confidential client**: its
code exchange and refreshes run on its server, which holds a client secret.
(A regular app's widgets sign in from the browser and need none of this.)

## Next.js

```ts
// lib/pontive.ts
import { pontiveAuth } from "@pontive/pontkit-nextjs/server";

export const pontive = pontiveAuth({
  issuer: process.env.PONTIVE_ISSUER!,          // your auth domain
  clientId: process.env.PONTIVE_CLIENT_ID!,     // the app's id
  clientSecret: process.env.PONTIVE_CLIENT_SECRET!,
  sessionSecret: process.env.PONTIVE_SESSION_SECRET!, // 32+ random characters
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
`https://<your origin>/login` as a post-logout redirect URI on the app. Sign-in
starts at `/api/auth/login`, sign-out at `/api/auth/logout`.

## What it handles for you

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
- **Nothing in the page.** Both tokens live only in an HttpOnly cookie,
  encrypted with your session secret. Page JavaScript never sees either.

## Other frameworks

`@pontive/pontkit-server` is the same thing on plain Web `Request`/`Response`:
`createServerAuth(config)` returns `handle(request)` for the sign-in routes,
`getSession(cookieHeader)`, and `refresh(request)` for whatever runs before
your handlers.
