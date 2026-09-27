/**
 * Server-side sessions for Pontive apps, on Web `Request`/`Response`.
 *
 * `createServerAuth` gives a server three things: routes for signing in and
 * out, a read-only `getSession`, and a `refresh` for middleware that keeps the
 * session's access token current without ever spending a refresh token twice.
 * Framework packages (such as `@pontive/pontkit-nextjs/server`) wrap it; use it
 * directly in anything else that speaks Request and Response.
 */
export { createServerAuth } from "./server-auth";
export { ACCESS_COOKIE, SESSION_HINT_COOKIE } from "./browser-mode";
export type { RefreshOutcome, ServerAuth, Session, SessionUser } from "./server-auth";
export {
  ORGANIZATION_ERROR_PARAM,
  SWITCH_ORGANIZATION_ROUTE,
  switchOrganizationPath,
  type Organization,
} from "./organization";
export type { ServerAuthConfig } from "./config";
