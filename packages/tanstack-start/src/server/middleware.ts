import { createMiddleware } from "@tanstack/react-start";
import type { ServerAuth, ServerAuthConfig } from "@pontive/server";
import type { PontiveRequestContext } from "./context";

/**
 * Pontive's request middleware, for `src/start.ts`:
 *
 * ```ts
 * import { createCsrfMiddleware, createStart } from '@tanstack/react-start'
 * import { pontiveMiddleware } from '@pontive/tanstack-start/server'
 *
 * export const startInstance = createStart(() => ({
 *   requestMiddleware: [
 *     createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === 'serverFn' }),
 *     pontiveMiddleware(),
 *   ],
 * }))
 * ```
 *
 * It answers the SDK's routes under `/api/auth` (sign-in, the callback,
 * sign-out, the widgets' frontend API), keeps every other request's session
 * fresh, and leaves the session for `getSession()`, `requireSession()`,
 * `sessionMiddleware` and the root route's `getPontive()`.
 *
 * Configured from the `PONTIVE_*` variables, read on the first request;
 * whatever `config` names wins. `api: { scopes }` asks sign-in for an access
 * token to your API, `PONTIVE_API_IDENTIFIER` unless `api.resource` names it.
 *
 * A `createStart()` of the app's own turns off the CSRF check Start gives
 * server functions by default: `createCsrfMiddleware` puts it back.
 */
export function pontiveMiddleware(config: ServerAuthConfig = {}) {
  let auth: ServerAuth | undefined;
  return createMiddleware().server<{ pontive: PontiveRequestContext }>(async (args) => {
    // Behind an import, so Start's compiler leaves it, and the server SDK
    // with it, out of the browser's bundle with the rest of this function.
    const { createAuth, handleRequest } = await import("./request");
    auth ??= createAuth(config);
    return (await handleRequest(auth, args)) as never;
  });
}
