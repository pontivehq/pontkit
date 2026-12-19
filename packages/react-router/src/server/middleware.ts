import type { MiddlewareFunction } from "react-router";
import type { ServerAuth, ServerAuthConfig } from "@pontive/server";
import type { ContextLike } from "./context";
import { basePathOf, createAuth, handleRequest } from "./request";

/**
 * Pontive's route middleware, for the root route:
 *
 * ```ts
 * // app/root.tsx
 * import { pontiveMiddleware } from '@pontive/react-router/server'
 *
 * export const middleware: Route.MiddlewareFunction[] = [pontiveMiddleware()]
 * ```
 *
 * It keeps every request's session fresh and leaves it on the router context
 * for `getSession()`, `requireSession()`, `requireAuth()` and the root
 * loader's `getPontive()`. The SDK's routes under `/api/auth` are a resource
 * route of their own (`handleAuth`), which it hands the server auth to.
 *
 * Configured from the `PONTIVE_*` variables, read on the first request;
 * whatever `config` names wins. `api: { scopes }` asks sign-in for an access
 * token to your API, `PONTIVE_API_IDENTIFIER` unless `api.resource` names it.
 */
export function pontiveMiddleware(config: ServerAuthConfig = {}): MiddlewareFunction<Response> {
  let auth: ServerAuth | undefined;
  const basePath = basePathOf(config);
  return async ({ request, context }, next) => {
    auth ??= createAuth(config);
    return handleRequest(auth, basePath, { request, context: context as unknown as ContextLike }, next);
  };
}
