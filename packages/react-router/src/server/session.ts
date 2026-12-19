import { redirectDocument } from "react-router";
import type { ProviderProps, Session } from "@pontive/server";
import type { PontiveProps } from "../props";
import { requestContext, type ContextLike } from "./context";

type Context = Pick<ContextLike, "get">;

/**
 * Who is signed in to this request, with the access token to call your API
 * with, or null. In a loader, an action or a middleware below the root's. A
 * loader returns what the page shows (`session.user`), never the session
 * itself, which holds the access token.
 */
export function getSession(context: Context): Session | null {
  return requestContext(context).session;
}

/**
 * The session, or a 401 when no one is signed in: for a loader or an action
 * that reads or changes private data, a resource route's above all. On a
 * page, the route's error boundary shows the 401.
 */
export function requireSession(context: Context): Session {
  const session = getSession(context);
  if (!session) throw new Response("No one is signed in.", { status: 401, statusText: "Unauthorized" });
  return session;
}

/**
 * The session, or off to sign in and back to the page: for the loader of a
 * page only signed-in users see.
 *
 * ```ts
 * export async function loader(args: Route.LoaderArgs) {
 *   const session = requireAuth(args)
 *   return { orders: await listOrders(session.accessToken) }
 * }
 * ```
 *
 * In the loader, not a middleware: a client navigation reaches the server
 * only for a route with a loader. It decides what the page shows; an action
 * that changes data checks the session itself (`requireSession()`).
 */
export function requireAuth({ context, url }: { context: Context; url: URL }): Session {
  const pontive = requestContext(context);
  if (pontive.session) return pontive.session;
  const returnTo = `${url.pathname}${url.search}`;
  throw redirectDocument(`${pontive.basePath}/login?${new URLSearchParams({ returnTo })}`);
}

/**
 * `<PontiveProvider>`'s props for this request, with who is signed in
 * (`session`: the user and organization, never a token). The root loader
 * returns them, so the page renders signed in or out on the server and in the
 * browser alike:
 *
 * ```tsx
 * export async function loader({ context }: Route.LoaderArgs) {
 *   return { pontive: await getPontive(context) }
 * }
 *
 * export default function App({ loaderData }: Route.ComponentProps) {
 *   return (
 *     <PontiveProvider {...loaderData.pontive}>
 *       <Outlet />
 *     </PontiveProvider>
 *   )
 * }
 * ```
 */
export async function getPontive(context: Context): Promise<PontiveProps> {
  const props: ProviderProps = await requestContext(context).providerProps();
  return props as PontiveProps;
}

/**
 * The SDK's routes under `/api/auth`: sign-in, its callback, sign-out, the
 * organization switch and the widgets' frontend API. A resource route's
 * loader and action, both:
 *
 * ```ts
 * // app/routes/auth.ts, as route('api/auth/*', 'routes/auth.ts') in app/routes.ts
 * import { handleAuth } from '@pontive/react-router/server'
 *
 * export const loader = handleAuth
 * export const action = handleAuth
 * ```
 */
export async function handleAuth({ request, context }: { request: Request; context: Context }): Promise<Response> {
  const answer = await requestContext(context).auth.handle(request);
  return answer ?? new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
}
