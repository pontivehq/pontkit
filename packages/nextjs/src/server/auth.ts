import { createElement, type ReactElement, type ReactNode } from "react";
import { createServerAuth, type ProviderProps, type ServerAuthConfig, type Session } from "@pontive/server";
import type { PontiveProviderProps as ReactProviderProps } from "@pontive/react";
// The client entry by its package name, a client boundary ("use client"), so
// its half of the provider renders in the browser and is not bundled here.
import { ServerPropsProvider } from "@pontive/nextjs";

/**
 * Server-side sessions for a Next.js app.
 *
 * ```ts
 * // lib/pontive.ts: every field falls back to its PONTIVE_* variable
 * export const pontive = pontiveAuth();
 *
 * // app/api/auth/[...pontive]/route.ts
 * export const { GET, POST } = pontive.handlers;
 *
 * // proxy.ts (middleware.ts before Next 16)
 * export function proxy(req: NextRequest) {
 *   return pontive.middleware(req);
 * }
 *
 * // any server component, route handler or server action
 * const session = await pontive.auth();
 *
 * // app/layout.tsx: the scaffold's own, with the provider around the page
 * <body>
 *   <pontive.Provider>{children}</pontive.Provider>
 * </body>
 * ```
 *
 * In development with no issuer configured it runs in **keyless mode**: the
 * first request creates an unclaimed development instance and writes its
 * settings to `.env.local` (pontive-spec 47 §6.2).
 *
 * The middleware is what keeps the session current: it refreshes before the
 * request is handled, where the new cookie can always be written, and passes
 * the refreshed cookie on to the page rendered for that same request. `auth()`
 * only reads — which is why it works in a server component, where cookies are
 * read-only.
 */

export type { ProviderProps, Session, SessionUser, ServerAuthConfig } from "@pontive/server";

/**
 * Decides what to do with a request once its session is known: return a
 * response (a redirect to sign in, say) or nothing to let it through. The SDK
 * adds its cookies to whichever response goes out.
 */
export type MiddlewareDecision = (session: Session | null, request: Request) => Response | undefined | Promise<Response | undefined>;

/**
 * What `pontive.Provider` takes besides the page: the app's own provider
 * inputs, the ones a Server Component can pass (plain values; no callbacks,
 * no client objects). The app id, the domain, the mode and the session are
 * the server's.
 */
export type PontiveProviderProps = Pick<
  ReactProviderProps,
  | "locales"
  | "theme"
  | "invitationUrl"
  | "signinRedirectUrl"
  | "continueHereUrl"
  | "organizationId"
  | "loginHint"
  | "autoRedirect"
  | "headers"
> & { children?: ReactNode };

export interface PontiveAuth {
  /** Route handlers for `app/api/auth/[...pontive]/route.ts` (or wherever `basePath` points). */
  handlers: { GET: (request: Request) => Promise<Response>; POST: (request: Request) => Promise<Response> };
  /** The signed-in session, or null. Read-only; safe in any server context. */
  auth(): Promise<Session | null>;
  /** Refreshes the session ahead of the request. Call it from `proxy.ts` / `middleware.ts`. */
  middleware(request: Request, decide?: MiddlewareDecision): Promise<Response>;
  /**
   * The `<PontiveProvider>` props the server knows: `appId` (no `NEXT_PUBLIC_` copy
   * of the client id), `domain`, and in keyless mode `claimUrl`, the claim
   * route the development banner links to. With a client secret also
   * `mode: "server"`, and `domain` is
   * `basePath`: the widgets reach the frontend API through the SDK's own
   * route, so `<Signin>` and `<Signup>` sign users in on your pages with the
   * session kept on the server (pontive-spec 52), and the signed-in widgets
   * get who is signed in (`session`) and draw their tokens through the same
   * route (§15.3). `pontive.Provider` passes them on; call it yourself only to render
   * a provider of your own. In server mode it reads the request's cookies, as
   * `auth()` does, so under Cache Components call it inside `<Suspense>`.
   */
  providerProps(): Promise<ProviderProps>;
  /**
   * The provider, for the root layout: wrap the page in it, inside `<body>`.
   * A Server Component that reads nothing itself, so the layout stays in the
   * static shell under Cache Components: it hands `providerProps()`, read for
   * the request, to its client half as a promise, which the page does not
   * wait for (pontive-spec 61 §6). The kit loads once they have come.
   */
  Provider(props: PontiveProviderProps): ReactElement;
}

/**
 * Waits for the request. Under Cache Components, `io()` suspends while Next
 * prerenders, so what follows (the cookies, the clock, the runtime config)
 * is read at request time, behind the caller's `<Suspense>`, never into the
 * static shell; it resolves at once during a request, inside a cache scope
 * (`"use cache: private"`), and in an app without Cache Components. Next 15
 * has no `io()`, and nothing to wait for: it prerenders nothing that reads
 * a request.
 */
async function requestTime(): Promise<void> {
  const cache = (await import("next/cache.js")) as { io?: () => Promise<void> };
  if (typeof cache.io === "function") await cache.io();
}

/**
 * Whether a request is the browser loading a page, the one kind of request a
 * redirect through the handshake can serve. A fetch, a form post or a Next
 * client-side navigation (an RSC request) would receive the handshake's HTML
 * redirect chain instead of what it asked for; those proceed without a session
 * while the browser SDK renews the token on its own.
 */
function isPageNavigation(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (request.headers.get("rsc") || request.headers.get("next-router-prefetch")) return false;

  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";

  return (request.headers.get("accept") ?? "").includes("text/html");
}

/**
 * Adds `Set-Cookie` values to a response. Some responses have immutable
 * headers — `Response.redirect()`'s, for one — so those are copied into one
 * that can take them. A NextResponse keeps its instructions (next, rewrite) in
 * headers too, so the copy carries them over.
 */
function withCookies(response: Response, setCookies: string[]): Response {
  if (setCookies.length === 0) return response;

  let target = response;
  try {
    for (const cookie of setCookies) target.headers.append("set-cookie", cookie);
    return target;
  } catch {
    target = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
  }

  for (const cookie of setCookies) target.headers.append("set-cookie", cookie);

  return target;
}

export function pontiveAuth(config: ServerAuthConfig = {}): PontiveAuth {
  const core = createServerAuth(config, { clientName: "@pontive/nextjs" });

  const route = async (request: Request) =>
    (await core.handle(request)) ?? new Response("Not found", { status: 404 });

  async function providerProps(): Promise<ProviderProps> {
    await requestTime();
    const props = await core.providerProps();
    if (props.mode !== "server") return props;

    // Server mode: who is signed in, for the signed-in widgets. Read as
    // auth() reads it; outside a request (a static render) there is no one.
    let cookieHeader: string;
    try {
      const { cookies } = await import("next/headers.js");
      cookieHeader = (await cookies()).toString();
    } catch {
      return props;
    }

    return core.providerProps(cookieHeader);
  }

  function PontiveProvider({ children, ...own }: PontiveProviderProps): ReactElement {
    return createElement(ServerPropsProvider, { ...own, serverProps: providerProps() }, children);
  }
  PontiveProvider.displayName = "pontive.Provider";

  return {
    handlers: { GET: route, POST: route },

    providerProps,

    Provider: PontiveProvider,

    async auth() {
      // Imported here, not at the top: next/headers only exists inside a
      // request, and this module is also loaded by middleware.
      const { cookies } = await import("next/headers.js");
      const store = await cookies();
      // The session's expiry is read against the clock.
      await requestTime();

      return core.getSession(store.toString());
    },

    async middleware(request, decide) {
      const { NextResponse } = await import("next/server.js");
      const outcome = await core.refresh(request);

      // Browser mode: a signed-in page navigation whose access token lapsed
      // goes through the auth server's handshake and comes straight back.
      if (outcome.handshake && isPageNavigation(request)) {
        return new Response(null, {
          status: 302,
          // Absolute: Next parses a middleware redirect's Location as a URL and
          // refuses a bare path. It relativizes it again on the way out, so the
          // browser still gets a path on the origin it asked.
          headers: { location: new URL(outcome.handshake, request.url).toString(), "cache-control": "no-store" },
        });
      }

      let response = decide ? await decide(outcome.session, request) : undefined;
      let prepared: string[] = [];
      if (!response) {
        // Pass the refreshed cookie on to whatever handles this request, so a
        // page rendered now reads the new token rather than the one the
        // browser sent.
        const headers = new Headers(request.headers);
        headers.set("cookie", outcome.cookieHeader);
        response = NextResponse.next({ request: { headers } });

        // A browser's load of the sign-in or sign-up page, signed out: the
        // widget's flow starts with the page, which arrives with its first
        // screen (pontive-spec 52 §14.3). Anything else sets nothing.
        if (!outcome.session) prepared = await core.prepareFlow(request);
      }

      return withCookies(response, [...outcome.setCookies, ...prepared]);
    },
  };
}
