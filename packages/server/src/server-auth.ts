import { base64url, type JWTPayload } from "jose";

import { createBrowserAuth } from "./browser-mode";
import { forwardFrontendApi } from "./frontend-api";
import { downstreamHeaders } from "./proxy-headers";
import { resolveConfig, type ResolvedConfig, type ServerAuthConfig } from "./config";
import {
  clearChunked,
  type CookieAttributes,
  formatCookieHeader,
  parseCookies,
  readChunked,
  serializeCookie,
  writeChunked,
} from "./cookies";
import {
  authorizationUrl,
  endSessionUrl,
  exchangeCode,
  pkceChallenge,
  PushedAuthorizationError,
  PushedAuthorizationUnsupportedError,
  pushAuthorizationRequest,
  randomValue,
  refreshTokens,
  revokeToken,
  TokenEndpointError,
  verifyIdToken,
  type ClientCredentials,
  type TokenResponse,
} from "./oidc";
import {
  AUTHORIZATION_RESPONSE_MESSAGE_TYPE,
  builderPreviewPreset,
  isBuilderPreviewHost,
  previewCallbackRedirectUri,
} from "./preview-hosts";
import { RefreshCoordinator } from "./refresh";
import { READ_TIMEOUT_MS, type PageRuntimeConfig, type RuntimeConfigCache } from "./runtime-config";
import { seal, unseal } from "./seal";
import {
  ORGANIZATION_ERROR_PARAM,
  claimsFromToken,
  organizationFromClaims,
  SWITCH_ORGANIZATION_ROUTE,
  type Organization,
} from "./organization";
import { SIGN_IN_ERROR_ROUTE, signInErrorCode, signInErrorPage } from "./sign-in-error";

export interface SessionUser {
  id: string;
  email?: string;
  name?: string;
  username?: string;
  picture?: string;
  emailVerified: boolean;
}

/** What `getSession` hands the app. */
export interface Session {
  user: SessionUser;
  /**
   * A valid access token, for calling APIs as this user. Addressed to the API
   * the app signs in for (`api`), which accepts it as `Authorization: Bearer`;
   * without one, to the app itself.
   */
  accessToken: string;
  /** When the access token expires, epoch milliseconds. */
  expiresAt: number;
  /** The issuer's session id (`sid`), when it sent one. */
  sessionId?: string;
  /**
   * The organization the session acts in, or null for none: a B2B session
   * whose app has not picked an organization, or whose user belongs to none.
   * A B2C session is always in the user's own organization, null only while
   * it is suspended. Move it with the `switch-organization` route
   * (`switchOrganizationPath`).
   */
  organization: Organization | null;
  /**
   * Every claim of the access token: the claims template's (say
   * `legacy_user_id`) beside the standard ones the fields above are read
   * from. A claim is whatever the issuer wrote, so check its type before
   * using it:
   *
   * ```ts
   * const legacyId = typeof session.claims.legacy_user_id === "string" ? session.claims.legacy_user_id : undefined;
   * ```
   */
  claims: Record<string, unknown>;
}

/**
 * The session as the SDK holds it: the session cookie's, plus the refresh
 * token, which the app never sees. The refresh token is kept in a cookie of its
 * own (`RefreshTokenCookie`), never in the session cookie.
 */
interface StoredSession extends Omit<Session, "organization" | "claims"> {
  refreshToken?: string;
  /**
   * Signed in embedded, by a flow on the app's own page (pontive-spec 52): the
   * session at the issuer is held by this app alone, so logout ends it by
   * revoking the refresh token rather than at the end-session endpoint.
   */
  embedded?: boolean;
}

/**
 * The refresh token's cookie, `{cookieName}_rt` (pontive-spec 52 §15.3 item
 * 2): apart from the session cookie, so a widget token's draw, which rotates
 * the refresh token, writes it without writing the session cookie, and cannot
 * undo an organization switch made beside it. Bound to its session by the
 * issuer's `sid`: one written for another session is not read.
 */
interface RefreshTokenCookie {
  refreshToken: string;
  sessionId?: string;
}

/** The two audiences a page may draw a widget token for, by name (pontive-spec 52 §15.3 item 1). */
export type WidgetAudience = "me" | "management";

/**
 * The header a widget token's request carries (`@pontive/pontkit-core`'s
 * server-mode account client sends it). The route refuses a request without
 * it: a page on another site cannot send a custom header without the
 * browser's preflight, which this route never answers.
 */
export const WIDGET_TOKEN_HEADER = "x-pontive-sdk";

/**
 * A drawn widget token's cookie, `{cookieName}_wt_me` or `_wt_mgmt`, on
 * `basePath` only: the token, when it expires, and the session and
 * organization it was drawn in, outside which it is not handed back. One per
 * audience, the last drawn: a page keeps the tokens it uses, so pages in
 * different organizations only draw again when they load.
 */
interface WidgetTokenCookie {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
  sessionId?: string;
  organizationId: string | null;
}

/** A sign-in in progress, sealed into its own short-lived cookie. */
interface SignInTransaction {
  state: string;
  verifier: string;
  nonce: string;
  returnTo: string;
  /** Started in a popup (`login?popup=1`): the callback hands back to the opener rather than redirecting. */
  popup?: boolean;
  /**
   * The redirect_uri the authorization request named, which the token request
   * repeats: the auth domain's hosted preview callback for a sign-in on an
   * app builder's preview, which the page that opened the popup forwards to
   * the callback route itself.
   */
  redirectUri?: string;
  /** The redirect_uri was the hosted preview callback. */
  previewCallback?: boolean;
  /** Started by a flow's start on the app's own page (pontive-spec 52 §14.2). */
  embedded?: boolean;
}

/** What a refresh produced, for the middleware to apply. */
export interface RefreshOutcome {
  /** The session after the refresh, or null when there is none (or it could not be refreshed). */
  session: Session | null;
  /** `Set-Cookie` values for the response. Empty when nothing changed. */
  setCookies: string[];
  /**
   * The request's `Cookie` header as it should be seen by whatever handles
   * this request next, carrying the refreshed session. Forward it, so a page
   * rendered on this very request reads the new token rather than the expired
   * one the browser sent.
   */
  cookieHeader: string;
  /**
   * Set when a signed-in browser's access token has lapsed and it must go
   * through the auth server's session handshake to renew it — browser mode
   * only. A path on this app's origin. Send a page navigation there; any other
   * request just proceeds without a session.
   */
  handshake?: string;
}

export interface ServerAuth {
  /**
   * Handles the SDK's routes under `basePath`: `/login`, `/callback`,
   * `/logout`, `/switch-organization`, and with a client secret the widgets'
   * frontend API, `/v1/frontend/…`, a flow's start bound to an authorization
   * request it pushes (pontive-spec 52). Null for any other path.
   */
  handle(request: Request): Promise<Response | null>;
  /**
   * The session in a `Cookie` header, or null. Read-only and never refreshes:
   * any server code can call it, including code that cannot set cookies.
   * Returns null for a session whose access token has expired — `refresh`,
   * run in middleware ahead of the request, is what keeps it current.
   */
  getSession(cookieHeader: string | null | undefined): Promise<Session | null>;
  /**
   * Refreshes the session when its access token is about to expire. For
   * middleware: it runs before anything renders, and its response can always
   * carry the new cookie. Concurrent calls for one session share one refresh.
   */
  refresh(request: Request): Promise<RefreshOutcome>;
  /**
   * Starts the widget's flow with the page (pontive-spec 52 §14.3): on a
   * browser's page load of `signInPath` or `signUpPath`, signed out, the
   * sign-in or sign-up flow is started as the widget would start it, so the
   * page arrives with its first screen. Returns the cookies to set on the
   * page's response (the flow's, the sign-in's transaction, and the first
   * screen for the widget), or none: in browser mode, on any other request,
   * when a flow is already running in this browser, or when the start fails
   * or takes over two seconds, and the widget then starts it as before. For
   * middleware, which can set cookies on a page's response.
   */
  prepareFlow(request: Request): Promise<string[]>;
  /**
   * What the app's `<PontiveProvider>` needs, from the server: the app's id (so no
   * `NEXT_PUBLIC_` copy of it is needed), the auth domain, and, while the
   * instance is an unclaimed one this project created (keyless mode), the
   * claim route for the development banner's *Claim it*. Render the provider
   * with them from server code.
   *
   * In server mode, given the request's `Cookie` header, also the signed-in
   * user and organization (`session`, nothing secret), which the signed-in
   * widgets read (pontive-spec 52 §15.3 item 3). `@pontive/nextjs` passes it.
   */
  providerProps(cookieHeader?: string | null): Promise<ProviderProps>;
}

/** Who is signed in, as the page's widgets read it: OpenID Connect's names, nothing secret. */
export interface ProviderSessionUser {
  sub: string;
  email?: string;
  name?: string;
  username?: string;
  picture?: string;
}

/** The session as `providerProps()` gives it to the page (server mode). */
export interface ProviderSession {
  user: ProviderSessionUser;
  organization: Organization | null;
}

/** `<PontiveProvider>`'s inputs the server knows (`appId`, `domain`, `claimUrl`, and in confidential mode `mode`). */
export interface ProviderProps {
  appId: string;
  /**
   * Where the widgets reach the frontend API on this origin: the auth proxy's
   * path (browser mode), or this SDK's route, `basePath` (confidential mode),
   * which forwards it.
   */
  domain: string;
  /** `{basePath}/claim`, only while this project's keyless instance is unclaimed. */
  claimUrl?: string;
  /** `"server"`: confidential mode, where this server holds the session (pontive-spec 52). Absent in browser mode. */
  mode?: "server";
  /**
   * The sign-in and sign-up pages, `signInPath` and `signUpPath`, in server
   * mode: the pages whose flow the middleware starts with the page load
   * (pontive-spec 52 §14.3), so the widgets name the same ones. Absent in
   * browser mode.
   */
  signinUrl?: string;
  signupUrl?: string;
  /**
   * The instance's runtime config, as this server last read it from the
   * issuer, and the URL it answers for on the page (`{domain}/v1/frontend/runtime-config`):
   * the page then loads the kit without asking for it first (pontive-spec 52
   * §14.5, C1). Absent while this server has no copy and none came within
   * 150 ms; the page asks for it then, as before.
   */
  runtimeConfig?: PageRuntimeConfig;
  /**
   * Server mode: who is signed in, or null for nobody, when `providerProps()`
   * was given the request's cookies. The signed-in widgets read it (pontive-spec
   * 52 §15.3 item 3); their tokens come from the SDK's `widget-token` route.
   */
  session?: ProviderSession | null;
  /**
   * Server mode: the auth domain, the issuer. The signed-in widgets call its
   * `/v1/me` with their token, while `domain` is the SDK's route, which
   * forwards the frontend API alone (pontive-spec 52 §15.3 item 4).
   */
  issuer?: string;
  /**
   * Server mode: the region's management API and authz host, from the
   * instance's runtime config, where the member and agent widgets and the
   * entitlement check call. Absent while this server has no runtime config:
   * the page then reads them from its own.
   */
  apiBaseUrl?: string;
  authzBaseUrl?: string;
  /** Server mode: the scopes the SDK signs in with, which the widgets' setup hints read. */
  scope?: string;
}

/** The route, under `basePath`, that draws a token for the signed-in widgets (pontive-spec 52 §15.3 item 1). */
export const WIDGET_TOKEN_ROUTE = "widget-token";

/** A widget token and the rotated refresh token its draw returned. */
interface DrawnWidgetToken {
  token: WidgetTokenCookie;
  refreshToken: string;
}

/**
 * A flow's start, under `basePath`: the one frontend API call the SDK answers
 * itself rather than only forwarding, binding the flow to an authorization
 * request it pushes (pontive-spec 52 §14.2).
 */
const FLOW_START = /^v1\/frontend\/authflows\/[^/]+\/start$/;

/**
 * The first screen of a flow started with the page, for the widget to read
 * (`@pontive/oidc-client`'s `takePreparedStart`): not HttpOnly, used once,
 * `__Host-` on https. Deflated (zlib) and base64url-encoded: a first screen is
 * over 3 KB of JSON, which as base64url alone outgrows a cookie.
 */
const PREPARED_START_COOKIE = "pontive_prepared_start";
const PREPARED_START_MAX_AGE = 120;
/** How long a page waits for its flow's start: past it, the widget starts it. */
const PREPARE_BUDGET_MS = 2000;
/** A cookie's name and value together stay under the 4096 bytes every browser keeps. */
const COOKIE_BYTES = 4000;

/** `text` deflated (zlib, RFC 1950), as `DecompressionStream("deflate")` reads it. */
async function deflate(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** auth-api's flow cookie for an intent (pontive-spec 52 F13): set, a flow is running in this browser. */
function flowCookieName(intent: string): string {
  return `__Host-pontive_authflow_session_${intent}`;
}

/** What a start asks the SDK to put on the authorization request it pushes: strings only, anything else ignored. */
interface AskedAuthorizationRequest {
  return_to?: string;
  organization_id?: string;
  login_hint?: string;
  invite_token?: string;
}

function askedAuthorizationRequest(value: unknown): AskedAuthorizationRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};

  const asked: AskedAuthorizationRequest = {};
  for (const key of ["return_to", "organization_id", "login_hint", "invite_token"] as const) {
    const field = (value as Record<string, unknown>)[key];
    if (typeof field === "string" && field !== "") asked[key] = field;
  }

  return asked;
}

/**
 * The start refused its `request_uri` as spent, expired or another app's: the
 * code `invalid_request_uri`, or a message that leads with it (identity-svc's
 * wording, which a gateway may pass on under a generic code). Read as the
 * browser SDK reads an error body: an `{ error: { code, message } }` envelope,
 * flat `code`/`message`, or OAuth's `error`/`error_description`.
 */
function requestUriRefused(status: number, text: string): boolean {
  if (status < 400) return false;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (!body || typeof body !== "object") return false;

  const flat = body as Record<string, unknown>;
  const envelope = flat.error && typeof flat.error === "object" ? (flat.error as Record<string, unknown>) : undefined;
  const code = envelope?.code ?? flat.code ?? (typeof flat.error === "string" ? flat.error : undefined);
  const message = envelope?.message ?? flat.message ?? flat.error_description;

  return code === "invalid_request_uri" || (typeof message === "string" && message.startsWith("invalid_request_uri:"));
}

const DEFAULT_ACCESS_TTL_SECONDS = 900;
const TRANSACTION_MAX_AGE = 600;
/**
 * Sign-ins one browser can have pending at once, each completed by its own
 * `state`: a tab's, another tab's, a start begun for the page a switch goes
 * to. A new one is added in front; past this many, the oldest goes.
 */
const PENDING_SIGN_INS = 4;
/** The transaction cookie's value stays under what every browser keeps. */
const TRANSACTION_COOKIE_BYTES = 3800;

/** A pending sign-in, and when it began (ms since the epoch, this server's clock). */
type PendingSignIn = SignInTransaction & { at: number };

/**
 * `raw` as a path with its query and fragment when it resolves on `base`'s
 * origin, as the widget reads a page's `redirect_url`; else undefined.
 */
function pathOnOrigin(raw: string | null, base: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw, base);
    return url.origin === new URL(base).origin ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch {
    return undefined;
  }
}

/** Only a same-origin path may be returned to after sign-in: no open redirect. */
function safePath(value: string | null | undefined, fallback: string): string {
  if (value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) return value;
  return fallback;
}

/** A JSON answer that no cache keeps. */
function json(status: number, body: unknown, setCookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);

  return new Response(JSON.stringify(body), { status, headers });
}

function redirect(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);

  return new Response(null, { status: 302, headers });
}

/** The `type` of the message a sign-in popup sends its opener: `@pontive/oidc-client`'s `POPUP_MESSAGE_TYPE`. */
export const POPUP_MESSAGE_TYPE = "pontive:popup-complete";

/**
 * The end of a sign-in that ran in a popup (`login?popup=1`): an app
 * builder's preview, framed on the builder's site, cannot send itself to the
 * sign-in page (pontive-spec 06, *SDK in builder previews*). The page hands
 * `location` — where a redirect would have gone, on this app's origin — to
 * the window that opened it, by `postMessage` to `origin` only, and closes.
 * Opened without an opener (the user went to the URL directly), it goes
 * there itself.
 *
 * The data rides in a JSON block whose `<` is escaped, so nothing in it can
 * end the script; the script itself is fixed.
 */
function popupResponse(location: string, origin: string, setCookies: string[]): Response {
  const data = JSON.stringify({ message: { type: POPUP_MESSAGE_TYPE, url: location }, origin }).replace(/</g, "\\u003c");
  const body =
    `<!doctype html><meta charset="utf-8"><title>Signing in</title>` +
    `<script type="application/json" id="pontive-popup">${data}</script>` +
    `<script>(function(){var d=JSON.parse(document.getElementById("pontive-popup").textContent);` +
    `var go=function(){window.location.replace(d.message.url)};` +
    `if(window.opener&&window.opener!==window){try{window.opener.postMessage(d.message,d.origin)}catch(e){}` +
    `window.close();setTimeout(go,1000)}else{go()}})()</script>`;

  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'",
    "x-content-type-options": "nosniff",
  });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);

  return new Response(body, { status: 200, headers });
}

/**
 * The page a sign-in on an app builder's preview starts from when it was not
 * opened in a popup (pontive-spec 06, *Builder previews*): the hosted preview
 * callback hands the authorization response to the window that opened the
 * popup, so this page opens it, inside the click, and is that window. It
 * takes the response only from that popup on the auth domain's origin,
 * forwards it to the callback route on this origin, and goes there.
 *
 * The script is fixed and runs by nonce; the data rides in a JSON block whose
 * `<` is escaped.
 */
function previewSignInPage(data: { popupUrl: string; authOrigin: string; callbackUrl: string }): Response {
  const nonce = randomValue();
  const json = JSON.stringify({ ...data, type: AUTHORIZATION_RESPONSE_MESSAGE_TYPE }).replace(/</g, "\\u003c");
  const body =
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Sign in</title>` +
    `<style>body{font-family:system-ui,sans-serif;margin:4rem auto;max-width:28rem;padding:0 1rem}</style>` +
    `<p>This preview signs in in a new window.</p><p><button id="go" type="button">Sign in</button></p><p id="status"></p>` +
    `<script type="application/json" id="pontive-preview-signin">${json}</script>` +
    `<script nonce="${nonce}">(function(){var d=JSON.parse(document.getElementById("pontive-preview-signin").textContent);` +
    `var s=document.getElementById("status");var w=null;` +
    `window.addEventListener("message",function(e){if(!w||e.source!==w||e.origin!==d.authOrigin)return;` +
    `var m=e.data;if(!m||m.type!==d.type||!m.response||typeof m.response!=="object")return;` +
    `var u=new URL(d.callbackUrl);["code","state","iss","error","error_description","error_uri"].forEach(function(k){` +
    `var v=m.response[k];if(typeof v==="string")u.searchParams.set(k,v)});try{w.close()}catch(x){}` +
    `if(u.origin===location.origin)location.replace(u.toString())});` +
    `document.getElementById("go").addEventListener("click",function(){` +
    `w=window.open(d.popupUrl,"pontive_signin_popup","popup=yes,width=500,height=680");` +
    `s.textContent=w?"Finish signing in in the new window.":"The sign-in window was blocked. Allow popups for this site and try again."})})()</script>`;

  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function publicOrigin(cfg: ResolvedConfig, request: Request): string {
  if (cfg.baseUrl) return cfg.baseUrl;

  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host")?.trim();
  if (host) {
    const proto =
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || new URL(request.url).protocol.replace(":", "");
    try {
      return new URL(`${proto}://${host}`).origin;
    } catch {
      // Fall through to the request URL.
    }
  }

  return new URL(request.url).origin;
}

function userFrom(claims: JWTPayload): SessionUser {
  const str = (key: string) => (typeof claims[key] === "string" ? (claims[key] as string) : undefined);
  const name =
    str("name") ?? ([str("given_name"), str("family_name")].filter(Boolean).join(" ") || undefined) ?? str("email");

  return {
    id: claims.sub ?? "",
    email: str("email"),
    name,
    username: str("preferred_username"),
    picture: str("picture"),
    emailVerified: claims.email_verified === true,
  };
}

function expiresAtFrom(token: TokenResponse): number {
  return Date.now() + (token.expires_in ?? DEFAULT_ACCESS_TTL_SECONDS) * 1000;
}

/** What both modes do; `createServerAuth` adds the provider's props and keyless mode's claim route. */
export type CoreAuth = Omit<ServerAuth, "providerProps">;

/**
 * The auth for a resolved config: the confidential mode's, or the browser
 * SDK's. `runtimeConfig` is the instance's, which names the management API a
 * widget token is drawn for.
 */
export function createCoreAuth(cfg: ResolvedConfig, runtimeConfig?: RuntimeConfigCache): CoreAuth {
  return cfg.mode === "browser" ? createBrowserAuth(cfg) : createSessionAuth(cfg, runtimeConfig);
}

/** The me audience, `https://{auth domain}/me/` (api-route-review D31): every `{auth}/v1/me/*` route's. */
export function meAudience(issuer: string): string {
  return `https://${new URL(issuer).host}/me/`;
}

/**
 * The management API's audience, its origin (api-route-review D51), from the
 * runtime config's `api_base_url`; null unless that is an absolute http(s) URL.
 */
export function managementAudience(body: Record<string, unknown> | undefined): string | null {
  const raw = body?.api_base_url;
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/** A widget token is handed back from its cookie while it has more than this left (pontive-spec 52 §15.3 item 2). */
const WIDGET_TOKEN_MARGIN_MS = 60_000;

function createSessionAuth(cfg: ResolvedConfig, runtimeConfig?: RuntimeConfigCache): CoreAuth {
  const client: ClientCredentials = { issuer: cfg.issuer, clientId: cfg.clientId, clientSecret: cfg.clientSecret };
  const txCookie = `${cfg.cookieName}_tx`;
  const coordinator = new RefreshCoordinator<StoredSession | null>();
  // A widget token's draw, keyed by the refresh token and the audience: never
  // handed the app's own refreshed tokens, nor the reverse (F38).
  const widgetCoordinator = new RefreshCoordinator<DrawnWidgetToken | null>();
  const rtCookie = `${cfg.cookieName}_rt`;
  // The widget tokens' cookies are on basePath, and a `__Host-` name is kept
  // only with `Path=/`: theirs take `__Secure-` instead.
  const wtBase = cfg.cookieName.startsWith("__Host-") ? `__Secure-${cfg.cookieName.slice("__Host-".length)}` : cfg.cookieName;
  const wtCookies: Record<WidgetAudience, string> = { me: `${wtBase}_wt_me`, management: `${wtBase}_wt_mgmt` };

  /** The sign-ins pending in this browser, newest first, none older than the transaction's lifetime. */
  async function pendingSignIns(cookies: Map<string, string>): Promise<PendingSignIn[]> {
    const raw = cookies.get(txCookie);
    const sealed = raw ? await unseal<{ pending?: unknown }>(raw, cfg.sessionSecret) : null;
    const now = Date.now();

    return (Array.isArray(sealed?.pending) ? (sealed.pending as unknown[]) : []).filter(
      (tx): tx is PendingSignIn =>
        !!tx &&
        typeof tx === "object" &&
        typeof (tx as PendingSignIn).state === "string" &&
        typeof (tx as PendingSignIn).at === "number" &&
        now - (tx as PendingSignIn).at < TRANSACTION_MAX_AGE * 1000,
    );
  }

  /**
   * The transaction cookie holding `pending`, newest first: as many as fit,
   * dropping the oldest, the newest always. None: the cookie is cleared.
   */
  async function transactionCookie(request: Request, pending: PendingSignIn[]): Promise<string> {
    for (let kept = Math.min(pending.length, PENDING_SIGN_INS); kept > 0; kept--) {
      const sealed = await seal({ pending: pending.slice(0, kept) }, cfg.sessionSecret, TRANSACTION_MAX_AGE);
      if (kept === 1 || sealed.length + txCookie.length + 1 <= TRANSACTION_COOKIE_BYTES) {
        return serializeCookie(txCookie, sealed, cookieAttrs(request, TRANSACTION_MAX_AGE));
      }
    }

    return serializeCookie(txCookie, "", cookieAttrs(request, 0));
  }

  /** The transaction cookie with `tx` added in front of the sign-ins this browser already has pending. */
  async function withSignIn(request: Request, tx: SignInTransaction): Promise<string> {
    const pending = await pendingSignIns(parseCookies(request.headers.get("cookie")));

    return transactionCookie(request, [{ ...tx, at: Date.now() }, ...pending.filter((p) => p.state !== tx.state)]);
  }

  const secure = (request: Request) => cfg.secureCookies ?? publicOrigin(cfg, request).startsWith("https:");
  // On an app builder's preview host the page is framed on the builder's
  // site, where a Lax cookie is never sent (ServerAuthConfig.iframeSafe).
  const crossSite = (request: Request) =>
    cfg.iframeSafe === true ||
    (cfg.iframeSafe === "auto" && isBuilderPreviewHost(new URL(publicOrigin(cfg, request)).hostname));
  const cookieAttrs = (request: Request, maxAge: number): CookieAttributes =>
    crossSite(request) ? { maxAge, secure: true, sameSite: "None" } : { maxAge, secure: secure(request) };
  // An app builder's preview signs in through the auth domain's hosted
  // preview callback (ServerAuthConfig.previewCallback).
  const usesPreviewCallback = (request: Request) =>
    cfg.previewCallback === "always" ||
    (cfg.previewCallback === "auto" && builderPreviewPreset(publicOrigin(cfg, request)) !== null);
  const callbackUrl = (request: Request) => `${publicOrigin(cfg, request)}${cfg.basePath}/callback`;
  const redirectUri = (request: Request) =>
    usesPreviewCallback(request)
      ? previewCallbackRedirectUri(cfg.issuer, publicOrigin(cfg, request))
      : (cfg.redirectUri ?? callbackUrl(request));
  const toSignIn = (request: Request, error?: string) => {
    const url = new URL(cfg.signInPath, publicOrigin(cfg, request));
    if (error) url.searchParams.set("error", error);
    return url.toString();
  };
  const loginUrl = (request: Request, returnTo?: string) => {
    const url = new URL(`${cfg.basePath}/login`, publicOrigin(cfg, request));
    if (returnTo) url.searchParams.set("returnTo", returnTo);
    return url.toString();
  };
  /**
   * Where a failed sign-in lands: the app's sign-in page when it ran there
   * (embedded) or the app named one, else the SDK's error page, since an app
   * that signs in on the hosted page has no `/login`.
   */
  const failedSignIn = (request: Request, error: string, tx: SignInTransaction | null) => {
    if (tx?.embedded || cfg.ownSignInPage) return toSignIn(request, error);
    const url = new URL(`${cfg.basePath}/${SIGN_IN_ERROR_ROUTE}`, publicOrigin(cfg, request));
    url.searchParams.set("error", signInErrorCode(error));
    if (tx) url.searchParams.set("returnTo", tx.returnTo);
    return url.toString();
  };
  const afterSignOut = (request: Request) => new URL(cfg.afterSignOutPath, publicOrigin(cfg, request)).toString();

  /**
   * The session in `cookies`, with its refresh token from its own cookie when
   * `withRefreshToken`: only one written for this session (its `sid`).
   */
  async function readStored(cookies: Map<string, string>, withRefreshToken = true): Promise<StoredSession | null> {
    const raw = readChunked(cookies, cfg.cookieName);
    if (raw === null) return null;

    const sealed = await unseal<StoredSession>(raw, cfg.sessionSecret);
    if (!sealed) {
      cfg.logger.warn("[pontive] session cookie could not be read (sealed with another secret, or truncated)");
      return null;
    }

    const { refreshToken: _never, ...stored } = sealed;
    if (!withRefreshToken) return stored;

    const held = cookies.get(rtCookie);
    const rt = held ? await unseal<RefreshTokenCookie>(held, cfg.sessionSecret) : null;
    if (held && rt?.sessionId !== stored.sessionId) {
      cfg.logger.warn("[pontive] the refresh token cookie could not be read, or is another session's");
    }

    return rt && rt.sessionId === stored.sessionId ? { ...stored, refreshToken: rt.refreshToken } : stored;
  }

  /**
   * The refresh token's cookie for `stored`, or its deletion when it has none.
   * Updates `cookies` in place, as `writeChunked` does.
   */
  async function refreshTokenCookie(cookies: Map<string, string>, stored: StoredSession, request: Request): Promise<string> {
    if (!stored.refreshToken) {
      cookies.delete(rtCookie);
      return serializeCookie(rtCookie, "", cookieAttrs(request, 0));
    }

    const held: RefreshTokenCookie = { refreshToken: stored.refreshToken, sessionId: stored.sessionId };
    const sealed = await seal({ ...held }, cfg.sessionSecret, cfg.sessionMaxAgeSeconds);
    cookies.set(rtCookie, sealed);

    return serializeCookie(rtCookie, sealed, cookieAttrs(request, cfg.sessionMaxAgeSeconds));
  }

  /** Writes the session cookie and the refresh token's. */
  async function writeStored(cookies: Map<string, string>, stored: StoredSession, request: Request): Promise<string[]> {
    const { refreshToken: _held, ...session } = stored;
    const sealed = await seal(session, cfg.sessionSecret, cfg.sessionMaxAgeSeconds);

    return [
      ...writeChunked(cookies, cfg.cookieName, sealed, cookieAttrs(request, cfg.sessionMaxAgeSeconds)),
      await refreshTokenCookie(cookies, stored, request),
    ];
  }

  /** Deletes the widget tokens' cookies: a sign-in, a switch and every sign-out do. */
  function clearWidgetTokens(cookies: Map<string, string>, request: Request): string[] {
    return Object.values(wtCookies).map((name) => {
      cookies.delete(name);
      return serializeCookie(name, "", { ...cookieAttrs(request, 0), path: cfg.basePath });
    });
  }

  /** Deletes every cookie the session is held in: the session's, the refresh token's and the widget tokens'. */
  function clearAll(cookies: Map<string, string>, request: Request): string[] {
    const setCookies = clearChunked(cookies, cfg.cookieName, cookieAttrs(request, 0));
    cookies.delete(rtCookie);

    return [...setCookies, serializeCookie(rtCookie, "", cookieAttrs(request, 0)), ...clearWidgetTokens(cookies, request)];
  }

  // The organization and the claims are read from the access token each time
  // rather than stored beside it, so they can never disagree with it.
  function publicSession(stored: StoredSession): Session {
    const { refreshToken: _refreshToken, embedded: _embedded, ...session } = stored;
    const claims = claimsFromToken(stored.accessToken);
    return { ...session, organization: organizationFromClaims(claims), claims };
  }

  async function signIn(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const previewCallback = usesPreviewCallback(request);
    const popup = url.searchParams.get("popup") === "1";

    // On a builder preview the response comes back to the window that opened
    // the popup, so a sign-in not started in one starts from a page that
    // opens it.
    if (previewCallback && !popup) {
      const popupUrl = new URL(`${cfg.basePath}/login`, publicOrigin(cfg, request));
      url.searchParams.forEach((value, key) => popupUrl.searchParams.set(key, value));
      popupUrl.searchParams.set("popup", "1");

      return previewSignInPage({
        popupUrl: popupUrl.toString(),
        authOrigin: new URL(cfg.issuer).origin,
        callbackUrl: callbackUrl(request),
      });
    }

    const tx: SignInTransaction = {
      state: randomValue(),
      verifier: randomValue(),
      nonce: randomValue(),
      returnTo: safePath(url.searchParams.get("returnTo") ?? url.searchParams.get("next"), cfg.afterSignInPath),
      popup,
      redirectUri: redirectUri(request),
      previewCallback,
    };

    const location = await authorizationUrl(client, cfg.fetch, {
      redirectUri: tx.redirectUri!,
      scopes: cfg.scopes,
      resource: cfg.resource,
      state: tx.state,
      nonce: tx.nonce,
      codeChallenge: await pkceChallenge(tx.verifier),
      prompt: cfg.prompt,
      // The organization the app wants this sign-in to start in; the user is
      // never asked to pick one.
      organizationId: url.searchParams.get("organization_id") ?? undefined,
      // Pre-fills the sign-in page with the address the user is expected to
      // sign in with — an accepted invitation sends its invitee here with it.
      loginHint: url.searchParams.get("login_hint") ?? undefined,
      // The invitation this sign-in accepts: an invitation's link lands on the
      // app's initiate_login_uri with it, and the issuer carries it on to the
      // sign-in page, whose flow accepts it (pontive-spec 06 D4).
      inviteToken: url.searchParams.get("invite_token") || undefined,
    });

    return redirect(location, [await withSignIn(request, tx)]);
  }

  /**
   * Whether a request comes from a page on this app's own origin: the
   * browser's `Sec-Fetch-Site`, else a matching `Origin`. Neither, and it is
   * refused: a cross-site page must not be able to start a sign-in here.
   */
  function fromThisOrigin(request: Request): boolean {
    const site = request.headers.get("sec-fetch-site");
    if (site) return site === "same-origin";

    return request.headers.get("origin") === publicOrigin(cfg, request);
  }

  const frontendApi = {
    issuer: cfg.issuer,
    basePath: cfg.basePath,
    fetch: cfg.fetch,
    ownCookie: (name: string) =>
      name === txCookie ||
      name === rtCookie ||
      name === wtCookies.me ||
      name === wtCookies.management ||
      name === cfg.cookieName ||
      name.startsWith(`${cfg.cookieName}.`),
    logger: cfg.logger,
    vouch: { clientId: cfg.clientId, clientSecret: cfg.clientSecret!, proxyHops: cfg.proxyHops },
  };

  /**
   * Builds a sign-in's transaction as `login` does, marked `embedded`, and
   * pushes its authorization request with the client's credentials. The
   * request's `return_to`, `organization_id`, `login_hint` and `invite_token`
   * are the start's; the flow takes them from the request, so the page cannot
   * widen it. A Response when the push failed.
   */
  async function pushFor(
    request: Request,
    asked: AskedAuthorizationRequest,
  ): Promise<{ tx: SignInTransaction; requestUri: string } | Response> {
    const tx: SignInTransaction = {
      state: randomValue(),
      verifier: randomValue(),
      nonce: randomValue(),
      returnTo: safePath(asked.return_to ?? null, cfg.afterSignInPath),
      popup: false,
      redirectUri: redirectUri(request),
      previewCallback: false,
      embedded: true,
    };

    try {
      const { request_uri: requestUri } = await pushAuthorizationRequest(client, cfg.fetch, {
        redirectUri: tx.redirectUri!,
        scopes: cfg.scopes,
        resource: cfg.resource,
        state: tx.state,
        nonce: tx.nonce,
        codeChallenge: await pkceChallenge(tx.verifier),
        prompt: cfg.prompt,
        organizationId: asked.organization_id,
        loginHint: asked.login_hint,
        inviteToken: asked.invite_token,
        authBaseUrl: `${publicOrigin(cfg, request)}${cfg.basePath}`,
      });

      return { tx, requestUri };
    } catch (err) {
      if (err instanceof PushedAuthorizationUnsupportedError) {
        cfg.logger.warn(`[pontive] embedded sign-in needs pushed authorization requests: ${err.message}`);
        return json(501, { error: "par_unsupported", error_description: err.message });
      }
      if (err instanceof PushedAuthorizationError) {
        cfg.logger.warn("[pontive] the issuer refused the pushed authorization request:", err.message);
        return json(502, { error: err.code, error_description: err.description || "the issuer refused the authorization request" });
      }

      cfg.logger.warn("[pontive] could not push the authorization request:", err instanceof Error ? err.message : String(err));
      return json(502, { error: "server_error", error_description: "could not reach the issuer" });
    }
  }

  /**
   * `POST {basePath}/v1/frontend/authflows/{intent}/start` (pontive-spec 52
   * §14.2): an embedded flow's start, one request from the page. The widget
   * sends what the authorization request should carry as
   * `authorization_request`; this pushes the request, sends the start on bound
   * to it (`request_uri`) by the forwarder's rules, and answers the auth
   * server's response with the sign-in's transaction cookie, which the
   * `callback` route reads when the flow ends in a code. A request refused on
   * the way (`invalid_request_uri`) is pushed again once.
   */
  async function startFlow(request: Request): Promise<Response> {
    if (!fromThisOrigin(request)) {
      return json(403, { error: "forbidden", error_description: "only a page on this app's origin can start a sign-in here" });
    }

    // A builder preview signs in through the hosted preview callback in a
    // popup; an embedded flow's code goes to this app's callback in the page
    // itself, which a preview's host is not registered for.
    if (usesPreviewCallback(request)) {
      return json(501, {
        error: "unsupported_on_preview",
        error_description: `embedded sign-in is not available on an app builder's preview; sign in through ${cfg.basePath}/login`,
      });
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return json(400, { error: "invalid_request", error_description: "a flow's start is a JSON object" });
    }

    const asked = askedAuthorizationRequest(body.authorization_request);
    delete body.authorization_request;

    for (let attempt = 1; ; attempt++) {
      const pushed = await pushFor(request, asked);
      if (pushed instanceof Response) return pushed;

      body.request_uri = pushed.requestUri;
      const started = (await forwardFrontendApi(request, frontendApi, JSON.stringify(body)))!;
      const text = await started.text();
      if (attempt === 1 && requestUriRefused(started.status, text)) continue;

      // Copied rather than reused, each Set-Cookie on its own: the flow cookie
      // the auth server set, then, once the flow is started, the transaction.
      const headers = downstreamHeaders(started);
      if (started.ok) headers.append("set-cookie", await withSignIn(request, pushed.tx));

      return new Response(text, { status: started.status, statusText: started.statusText, headers });
    }
  }

  /**
   * Which flow a request's page starts with it (pontive-spec 52 §14.3), or
   * null. Only a browser's load of the sign-in or sign-up page, never a
   * prefetch, prerender or router fetch, nor a client that sends no fetch
   * metadata (most bots, uptime checks and link previews start nothing). Not
   * when a flow is already running in this browser, which the widget resumes
   * or replaces as before, nor a link that resumes one, nor for anyone signed
   * in, nor on an app builder's preview.
   */
  function preparableIntent(request: Request): "signin" | "signup" | null {
    if (request.method !== "GET") return null;

    const h = request.headers;
    if (h.get("sec-fetch-mode") !== "navigate" || h.get("sec-fetch-dest") !== "document") return null;
    if (h.has("sec-purpose") || h.has("purpose")) return null;

    const url = new URL(request.url);
    const intent = url.pathname === cfg.signInPath ? "signin" : url.pathname === cfg.signUpPath ? "signup" : null;
    if (!intent) return null;
    if (url.searchParams.has("resume") || url.searchParams.has("continue")) return null;

    const cookies = parseCookies(h.get("cookie"));
    if (cookies.has(flowCookieName(intent)) || readChunked(cookies, cfg.cookieName) !== null) return null;
    if (usesPreviewCallback(request)) return null;

    return intent;
  }

  async function prepareFlow(request: Request): Promise<string[]> {
    const intent = preparableIntent(request);
    if (!intent) return [];

    // The start the widget would send from this page (oidc-client's
    // startNewFlow): the page's URL and query, the app's sign-in and sign-up
    // pages, and what its authorization request asks. Scope and flow are the
    // pushed request's and the app's (pontive-spec 52 F25).
    const origin = publicOrigin(cfg, request);
    const url = new URL(request.url);
    const page = `${url.pathname}${url.search}`;
    const query = url.searchParams;

    const asked: AskedAuthorizationRequest = {};
    const returnTo = pathOnOrigin(query.get("redirect_url"), `${origin}${page}`);
    if (returnTo) asked.return_to = returnTo;
    for (const key of ["organization_id", "login_hint", "invite_token"] as const) {
      const value = query.get(key);
      if (value) asked[key] = value;
    }
    const locales = query.get("locales") || undefined;
    const metadata: Record<string, string> = {};
    query.forEach((value, key) => {
      metadata[key] = value;
    });

    const body = {
      app_id: cfg.clientId,
      origin_url: `${origin}${page}`,
      signin_url: cfg.signInPath,
      signup_url: cfg.signUpPath,
      ...(locales ? { locales } : {}),
      metadata,
      auth_base_url: `${origin}${cfg.basePath}`,
      authorization_request: asked,
    };

    // As the widget's start arrives here: same-origin, from the user's browser
    // (its cookies, language, agent and address), through step A's handler.
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json",
      origin,
      "sec-fetch-site": "same-origin",
    });
    for (const name of ["cookie", "user-agent", "accept-language", "x-forwarded-for", "x-real-ip"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const start = new Request(`${origin}${cfg.basePath}/v1/frontend/authflows/${intent}/start`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let started: Response | null;
    try {
      started = await Promise.race([
        startFlow(start),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), PREPARE_BUDGET_MS);
        }),
      ]);
    } catch (err) {
      cfg.logger.warn("[pontive] could not start the flow with the page; the widget starts it:", err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      clearTimeout(timer);
    }

    if (!started) {
      cfg.logger.warn(`[pontive] the flow did not start with the page within ${PREPARE_BUDGET_MS} ms; the widget starts it`);
      return [];
    }
    const text = await started.text();
    if (!started.ok) {
      cfg.logger.warn(`[pontive] could not start the flow with the page (${started.status}); the widget starts it:`, text.slice(0, 200));
      return [];
    }

    let answer: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) answer = parsed as Record<string, unknown>;
    } catch {
      // Not a first screen.
    }
    // A start that is already the end, or moves on at once, is the widget's
    // to start and follow: only a first screen comes with the page.
    if (!answer || answer.auth_result != null || answer.redirection != null) return [];

    let value: string;
    try {
      value = base64url.encode(
        await deflate(
          JSON.stringify({
            v: 1,
            intent,
            page,
            at: Date.now(),
            asked: { authorization_request: asked, locales, signin_url: cfg.signInPath, signup_url: cfg.signUpPath },
            response: answer,
          }),
        ),
      );
    } catch (err) {
      // A runtime without CompressionStream.
      cfg.logger.warn("[pontive] could not write the flow's first screen; the widget starts the flow:", err instanceof Error ? err.message : String(err));
      return [];
    }
    const attrs = cookieAttrs(request, PREPARED_START_MAX_AGE);
    const name = attrs.secure ? `__Host-${PREPARED_START_COOKIE}` : PREPARED_START_COOKIE;
    if (name.length + value.length + 1 > COOKIE_BYTES) {
      cfg.logger.warn("[pontive] the flow's first screen is too large for a cookie; the widget starts the flow");
      return [];
    }

    return [...started.headers.getSetCookie(), serializeCookie(name, value, { ...attrs, httpOnly: false })];
  }

  async function callback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cookies = parseCookies(request.headers.get("cookie"));

    // The pending sign-in this callback ends, found by its state, and used
    // once whatever happens next. The others pending in this browser (another
    // tab's, a start begun for another page) stay for their own callbacks. An
    // answer without a state (an issuer's error may leave it out) can only be
    // the browser's one pending sign-in.
    const state = url.searchParams.get("state");
    const pending = await pendingSignIns(cookies);
    const tx = state
      ? (pending.find((p) => p.state === state) ?? null)
      : pending.length === 1
        ? pending[0]
        : null;
    const setCookies = tx ? [await transactionCookie(request, pending.filter((p) => p !== tx))] : [];
    const code = url.searchParams.get("code");
    // A sign-in that ran in a popup ends by handing back to its opener —
    // unless it went through the hosted preview callback, which handed back
    // already: this request is the opener's own.
    const finish = (location: string) =>
      tx?.popup && !tx.previewCallback
        ? popupResponse(location, publicOrigin(cfg, request), setCookies)
        : redirect(location, setCookies);

    const issuerError = url.searchParams.get("error");
    if (issuerError) {
      const description = url.searchParams.get("error_description");
      cfg.logger.warn(
        `[pontive] sign-in failed: the authorization server answered ${JSON.stringify(issuerError)}` +
          (description ? `: ${JSON.stringify(description)}` : ""),
      );
      return finish(failedSignIn(request, issuerError, tx));
    }

    if (!tx || !code || state !== tx.state) {
      cfg.logger.warn("[pontive] sign-in failed: the callback matched no sign-in in progress here (it expired, was used, or began in another browser)");
      return finish(failedSignIn(request, "invalid_state", tx));
    }

    // A response the page forwarded from the hosted preview callback names
    // its issuer (RFC 9207); one naming another is not this sign-in's.
    const iss = url.searchParams.get("iss");
    if (tx.previewCallback && iss !== null && iss !== cfg.issuer) {
      return finish(failedSignIn(request, "invalid_issuer", tx));
    }

    try {
      const tokens = await exchangeCode(client, cfg.fetch, {
        code,
        codeVerifier: tx.verifier,
        // Exactly as the authorization request named it.
        redirectUri: tx.redirectUri ?? redirectUri(request),
      });
      if (!tokens.id_token) throw new Error("the token response carried no id_token; is the openid scope requested?");

      const claims = await verifyIdToken(client, cfg.fetch, tokens.id_token, tx.nonce);
      const stored: StoredSession = {
        user: userFrom(claims),
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: expiresAtFrom(tokens),
        sessionId: typeof claims.sid === "string" ? claims.sid : undefined,
        ...(tx.embedded ? { embedded: true } : {}),
      };

      // Another session's widget tokens never carry over to this one.
      setCookies.push(...(await writeStored(cookies, stored, request)), ...clearWidgetTokens(cookies, request));
    } catch (err) {
      cfg.logger.warn("[pontive] sign-in failed:", err instanceof Error ? err.message : String(err));
      return finish(failedSignIn(request, "exchange_failed", tx));
    }

    return finish(new URL(tx.returnTo, publicOrigin(cfg, request)).toString());
  }

  async function signOut(request: Request): Promise<Response> {
    const cookies = parseCookies(request.headers.get("cookie"));
    // Read before clearing: the session holds the sid the issuer's logout needs.
    const stored = await readStored(cookies);
    const setCookies = clearAll(cookies, request);

    // Signed in embedded: no browser holds the session at the issuer, and
    // one the browser may hold there for another app is not this one. Revoking
    // the refresh token with the client's credentials ends it (pontive-spec 52
    // §7); the end-session endpoint is not visited.
    if (stored?.embedded) {
      await revokeEmbedded(stored);
      return redirect(afterSignOut(request), setCookies);
    }

    let location = afterSignOut(request);
    try {
      location =
        (await endSessionUrl(client, cfg.fetch, {
          postLogoutRedirectUri: afterSignOut(request),
          sessionId: stored?.sessionId,
        })) ?? location;
    } catch (err) {
      // An unreachable issuer must not stop the local sign-out.
      cfg.logger.warn("[pontive] could not reach the issuer to end its session:", err instanceof Error ? err.message : String(err));
    }

    return redirect(location, setCookies);
  }

  /** Revokes an embedded session's refresh token. Logged only: a failure must not stop the local sign-out. */
  async function revokeEmbedded(stored: StoredSession): Promise<void> {
    if (!stored.refreshToken) {
      cfg.logger.warn("[pontive] the embedded session has no refresh token to revoke; its issuer session ends when it expires");
      return;
    }

    try {
      const status = await revokeToken(client, cfg.fetch, stored.refreshToken, "refresh_token");
      if (status === null) {
        cfg.logger.warn("[pontive] the issuer offers no revocation_endpoint; the embedded session ends when it expires");
      } else if (status < 200 || status >= 300) {
        cfg.logger.warn(`[pontive] revoking the embedded session's refresh token answered ${status}`);
      }
    } catch (err) {
      cfg.logger.warn(
        "[pontive] could not reach the issuer to revoke the embedded session:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  function renewed(stored: StoredSession, tokens: TokenResponse): StoredSession {
    return {
      ...stored,
      accessToken: tokens.access_token,
      // A response without one means rotation is off: the token in hand is still current.
      refreshToken: tokens.refresh_token ?? stored.refreshToken,
      expiresAt: expiresAtFrom(tokens),
    };
  }

  /**
   * Moves the session to another organization: a refresh that names it. The
   * user must be able to act there; a refusal leaves the session exactly as it
   * was and tells the app why on its return path, because a refused switch is
   * not a sign-out.
   *
   * Asked for JSON (`Accept: application/json`, the server-mode organization
   * switcher, pontive-spec 52 §15.3 item 3), from a page on this origin only,
   * it answers `{ organization }`, or the refusal's code: `403 not_a_member`,
   * `401 not_signed_in`, `400 invalid_request`, `502 switch_failed`. Either
   * way a switch clears the widget tokens, which were drawn in the
   * organization left.
   */
  async function switchOrganization(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cookies = parseCookies(request.headers.get("cookie"));
    const returnTo = safePath(url.searchParams.get("returnTo"), cfg.afterSignInPath);
    const organizationId = url.searchParams.get("organization_id");
    const wantsJson = (request.headers.get("accept") ?? "").includes("application/json");
    const back = (error?: string) => {
      const target = new URL(returnTo, publicOrigin(cfg, request));
      if (error) target.searchParams.set(ORGANIZATION_ERROR_PARAM, error);
      return target.toString();
    };
    const refused = (status: number, error: string) => (wantsJson ? json(status, { error }) : redirect(back(error)));

    if (wantsJson && !fromThisOrigin(request)) {
      return json(403, { error: "forbidden", error_description: "only a page on this app's origin can switch its organization" });
    }

    const stored = await readStored(cookies);
    if (!stored?.refreshToken) {
      if (wantsJson) return json(401, { error: "not_signed_in" });
      return redirect(cfg.ownSignInPage ? toSignIn(request) : loginUrl(request, returnTo));
    }
    if (!organizationId) return refused(400, "invalid_request");

    let tokens: TokenResponse;
    try {
      // Not through the coordinator: a switch is not interchangeable with a
      // plain refresh another request may be running for the same token. Both
      // spending it at once is what the auth server's reuse grace is for.
      tokens = await refreshTokens(client, cfg.fetch, stored.refreshToken, { organizationId });
    } catch (err) {
      if (err instanceof TokenEndpointError && err.code === "invalid_request") return refused(403, "not_a_member");

      cfg.logger.warn("[pontive] organization switch failed:", err instanceof Error ? err.message : String(err));
      return refused(502, "switch_failed");
    }

    const switched = renewed(stored, tokens);
    const setCookies = [...(await writeStored(cookies, switched, request)), ...clearWidgetTokens(cookies, request)];

    return wantsJson
      ? json(200, { organization: publicSession(switched).organization }, setCookies)
      : redirect(back(), setCookies);
  }

  /**
   * `POST {basePath}/widget-token` with
   * `{ "audience": "me" | "management", "organization_id"?: "org_…" }`
   * (pontive-spec 52 §15.3 items 1 and 2): a token for the signed-in widgets,
   * drawn with the session's refresh token, which this server holds. Answers
   * `{ access_token, scopes, expires_in }`, the shape `@pontive/oidc-client`
   * hands the widgets in browser mode.
   *
   * - The audience is mapped here from its name, never taken from the page: the
   *   me audience from the issuer, the management API's origin from the
   *   instance's runtime config. So the page cannot ask for a token to any
   *   other API.
   * - `organization_id` names the organization the token acts in, the session
   *   staying where it is (pontive-spec 66, P1 and P2), so each browser tab can
   *   act in its own. The issuer checks the user can act there: `403
   *   not_a_member` otherwise, and the session is as it was. Without it the
   *   token is the session's organization's.
   * - Only a page on this origin, with the SDK's header, may ask: the session
   *   cookie rides on every request to the app.
   * - A token still good for a minute, drawn for this session in the
   *   organization asked for, is handed back from its cookie, so a page
   *   load does not draw again.
   * - A draw writes the rotated refresh token's cookie and its own token's,
   *   never the session cookie: it cannot undo a switch or another audience's
   *   draw, and it leaves the app's own access token as it is.
   * - No session, or a refresh token the issuer refuses: `401 not_signed_in`,
   *   with every cookie cleared, as the middleware's refresh signs the user
   *   out. A draw refused for its scope or audience: `400` with the issuer's
   *   code (`invalid_scope`, `invalid_target`).
   */
  async function widgetToken(request: Request): Promise<Response> {
    if (!fromThisOrigin(request) || !request.headers.has(WIDGET_TOKEN_HEADER)) {
      return json(403, { error: "forbidden", error_description: "only the widgets on this app's origin can ask for a token" });
    }

    let asked: { audience?: unknown; organization_id?: unknown } | null;
    try {
      asked = (await request.json()) as typeof asked;
    } catch {
      asked = null;
    }
    const name = asked?.audience;
    if (name !== "me" && name !== "management") {
      return json(400, { error: "invalid_request", error_description: 'audience is "me" or "management"' });
    }

    // Named but empty is refused, never read as the session's: the page meant one.
    const named = asked?.organization_id ?? undefined;
    if (named !== undefined && (typeof named !== "string" || named === "")) {
      return json(400, { error: "invalid_request", error_description: "organization_id is an organization's id" });
    }

    const cookies = parseCookies(request.headers.get("cookie"));
    const stored = await readStored(cookies);
    if (!stored?.refreshToken) return json(401, { error: "not_signed_in" }, clearAll(cookies, request));

    let audience: string | null;
    if (name === "me") {
      audience = meAudience(cfg.issuer);
    } else {
      audience = managementAudience(await runtimeConfig?.forPage(READ_TIMEOUT_MS));
      if (!audience) {
        cfg.logger.warn("[pontive] the instance's runtime config names no management API; no management token can be drawn");
        return json(503, { error: "temporarily_unavailable", error_description: "the management API is not known yet" });
      }
    }

    const organizationId = named ?? publicSession(stored).organization?.id ?? null;
    const answer = (token: WidgetTokenCookie, setCookies: string[] = []) =>
      json(
        200,
        {
          access_token: token.accessToken,
          scopes: token.scopes,
          expires_in: Math.max(0, Math.floor((token.expiresAt - Date.now()) / 1000)),
        },
        setCookies,
      );

    const heldRaw = cookies.get(wtCookies[name]);
    const held = heldRaw ? await unseal<WidgetTokenCookie>(heldRaw, cfg.sessionSecret) : null;
    if (
      held &&
      held.sessionId === stored.sessionId &&
      held.organizationId === organizationId &&
      Date.now() < held.expiresAt - WIDGET_TOKEN_MARGIN_MS
    ) {
      return answer(held);
    }

    let drawn: DrawnWidgetToken | null;
    try {
      drawn = await widgetCoordinator.run(`${stored.refreshToken} ${audience} ${named ?? ""}`, () =>
        drawWidgetToken(stored, audience, organizationId, named),
      );
    } catch (err) {
      if (named && err instanceof TokenEndpointError && err.code === "invalid_request") {
        return json(403, { error: "not_a_member", error_description: "the user cannot act in that organization" });
      }
      if (err instanceof TokenEndpointError) {
        return json(400, { error: err.code, error_description: "the issuer refused the widget token" });
      }

      cfg.logger.warn("[pontive] could not draw a widget token:", err instanceof Error ? err.message : String(err));
      return json(502, { error: "temporarily_unavailable", error_description: "could not reach the issuer" });
    }

    if (!drawn) return json(401, { error: "not_signed_in" }, clearAll(cookies, request));

    const rotated = await refreshTokenCookie(cookies, { ...stored, refreshToken: drawn.refreshToken }, request);
    if (named && drawn.token.organizationId !== named) {
      // An issuer that does not know token_organization_id ignores it and
      // answers for the session's organization: never handed to a page that
      // named another. The refresh token was spent all the same.
      cfg.logger.warn("[pontive] the issuer did not answer with a token for the organization a widget named");
      return json(502, { error: "organization_mismatch", error_description: "the issuer answered for another organization" }, [rotated]);
    }

    const maxAge = Math.max(0, Math.floor((drawn.token.expiresAt - Date.now()) / 1000));
    const sealed = await seal({ ...drawn.token }, cfg.sessionSecret, maxAge);

    return answer(drawn.token, [
      rotated,
      serializeCookie(wtCookies[name], sealed, { ...cookieAttrs(request, maxAge), path: cfg.basePath }),
    ]);
  }

  /**
   * Spends the refresh token once for a widget token, returning it with the
   * rotated refresh token, or null when the issuer refused the refresh token
   * for good. A refusal of the scope, the audience or the named organization
   * throws, and so does anything transient, so the coordinator hands neither to
   * other requests.
   *
   * The token is kept under the organization it says it acts in: the session
   * at the issuer may have moved since the session cookie was written.
   */
  async function drawWidgetToken(
    stored: StoredSession,
    audience: string,
    organizationId: string | null,
    named?: string,
  ): Promise<DrawnWidgetToken | null> {
    try {
      const tokens = await refreshTokens(client, cfg.fetch, stored.refreshToken!, {
        resource: audience,
        tokenOrganizationId: named,
      });
      const claims = claimsFromToken(tokens.access_token);
      const readable = Object.keys(claims).length > 0;

      return {
        // A response without one means rotation is off: the token in hand is still current.
        refreshToken: tokens.refresh_token ?? stored.refreshToken!,
        token: {
          accessToken: tokens.access_token,
          expiresAt: expiresAtFrom(tokens),
          scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
          sessionId: stored.sessionId,
          organizationId: readable ? (organizationFromClaims(claims)?.id ?? null) : named ? null : organizationId,
        },
      };
    } catch (err) {
      if (named && err instanceof TokenEndpointError && err.code === "invalid_request") throw err;
      if (err instanceof TokenEndpointError && (err.code === "invalid_scope" || err.code === "invalid_target")) throw err;
      if (err instanceof TokenEndpointError && err.status >= 400 && err.status < 500) {
        cfg.logger.warn("[pontive] the refresh token was refused for a widget token; signing out:", err.message);
        return null;
      }

      throw err;
    }
  }

  /**
   * Spends the refresh token once, returning the refreshed session, or null
   * when the issuer refused it for good. Anything transient throws instead, so
   * the coordinator does not hand a passing failure to other requests.
   */
  async function refreshStored(stored: StoredSession): Promise<StoredSession | null> {
    try {
      const tokens = await refreshTokens(client, cfg.fetch, stored.refreshToken!);

      return renewed(stored, tokens);
    } catch (err) {
      if (err instanceof TokenEndpointError && err.status >= 400 && err.status < 500) {
        cfg.logger.warn("[pontive] refresh refused; signing out:", err.message);
        return null;
      }

      throw err;
    }
  }

  return {
    async handle(request) {
      const { pathname } = new URL(request.url);
      if (!pathname.startsWith(`${cfg.basePath}/`)) return null;

      const route = pathname.slice(cfg.basePath.length + 1);
      if (route === "login" && request.method === "GET") return signIn(request);
      if (route === "callback" && request.method === "GET") return callback(request);
      if (route === "logout" && (request.method === "GET" || request.method === "POST")) return signOut(request);
      if (route === SIGN_IN_ERROR_ROUTE && request.method === "GET") {
        const asked = new URL(request.url).searchParams;
        return signInErrorPage(asked.get("error"), loginUrl(request, safePath(asked.get("returnTo"), cfg.afterSignInPath)));
      }
      if (route === SWITCH_ORGANIZATION_ROUTE && (request.method === "GET" || request.method === "POST")) {
        return switchOrganization(request);
      }
      if (route === WIDGET_TOKEN_ROUTE && request.method === "POST") return widgetToken(request);

      // A flow's start, bound here to an authorization request (pontive-spec 52 §14.2).
      if (request.method === "POST" && FLOW_START.test(route)) return startFlow(request);

      // The widgets' frontend API, under this route rather than an auth proxy
      // (pontive-spec 52 §6.1). The session and transaction cookies stay here.
      return forwardFrontendApi(request, frontendApi);
    },

    prepareFlow,

    async getSession(cookieHeader) {
      const stored = await readStored(parseCookies(cookieHeader), false);
      if (!stored) return null;

      if (Date.now() >= stored.expiresAt) {
        cfg.logger.warn(
          "[pontive] the session's access token has expired and getSession cannot refresh it. " +
            "Run the SDK's middleware on this path so it refreshes before the request is handled.",
        );
        return null;
      }

      return publicSession(stored);
    },

    async refresh(request) {
      const cookies = parseCookies(request.headers.get("cookie"));
      const unchanged = (session: Session | null): RefreshOutcome => ({
        session,
        setCookies: [],
        cookieHeader: request.headers.get("cookie") ?? "",
      });

      const stored = await readStored(cookies);
      if (!stored) return unchanged(null);

      // The SDK's own routes manage the session themselves. Refreshing ahead of
      // them only spends a refresh token that sign-out is about to discard, and
      // puts a second session cookie on the response it clears.
      if (new URL(request.url).pathname.startsWith(`${cfg.basePath}/`)) {
        return unchanged(Date.now() < stored.expiresAt ? publicSession(stored) : null);
      }

      if (Date.now() < stored.expiresAt - cfg.refreshSkewSeconds * 1000) return unchanged(publicSession(stored));

      const signOutNow = (): RefreshOutcome => {
        const setCookies = clearAll(cookies, request);
        return { session: null, setCookies, cookieHeader: formatCookieHeader(cookies) };
      };

      if (!stored.refreshToken) return signOutNow();

      let refreshed: StoredSession | null;
      try {
        refreshed = await coordinator.run(stored.refreshToken, () => refreshStored(stored));
      } catch (err) {
        // Transient: keep the session and let the next request try again. The
        // token may still have a few seconds of the skew left.
        cfg.logger.warn("[pontive] refresh failed, will retry:", err instanceof Error ? err.message : String(err));
        return unchanged(Date.now() < stored.expiresAt ? publicSession(stored) : null);
      }

      if (!refreshed) return signOutNow();

      const setCookies = await writeStored(cookies, refreshed, request);

      return { session: publicSession(refreshed), setCookies, cookieHeader: formatCookieHeader(cookies) };
    },
  };
}
