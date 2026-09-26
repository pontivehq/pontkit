import type { JWTPayload } from "jose";

import { createBrowserAuth } from "./browser-mode";
import { resolveConfig, type ResolvedConfig, type ServerAuthConfig } from "./config";
import {
  clearChunked,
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
  randomValue,
  refreshTokens,
  TokenEndpointError,
  verifyIdToken,
  type ClientCredentials,
  type TokenResponse,
} from "./oidc";
import { RefreshCoordinator } from "./refresh";
import { seal, unseal } from "./seal";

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
  /** A valid access token, for calling APIs as this user. */
  accessToken: string;
  /** When the access token expires, epoch milliseconds. */
  expiresAt: number;
  /** The issuer's session id (`sid`), when it sent one. */
  sessionId?: string;
}

/** What the cookie holds: the session plus the refresh token, which the app never sees. */
interface StoredSession extends Session {
  refreshToken?: string;
}

/** A sign-in in progress, sealed into its own short-lived cookie. */
interface SignInTransaction {
  state: string;
  verifier: string;
  nonce: string;
  returnTo: string;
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
   * Handles the SDK's routes under `basePath`: `/login`, `/callback` and
   * `/logout`. Null for any other path.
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
}

const DEFAULT_ACCESS_TTL_SECONDS = 900;
const TRANSACTION_MAX_AGE = 600;

/** Only a same-origin path may be returned to after sign-in: no open redirect. */
function safePath(value: string | null | undefined, fallback: string): string {
  if (value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) return value;
  return fallback;
}

function redirect(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);

  return new Response(null, { status: 302, headers });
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

export function createServerAuth(config: ServerAuthConfig): ServerAuth {
  const cfg = resolveConfig(config);
  if (cfg.mode === "browser") return createBrowserAuth(cfg);

  const client: ClientCredentials = { issuer: cfg.issuer, clientId: cfg.clientId, clientSecret: cfg.clientSecret };
  const txCookie = `${cfg.cookieName}_tx`;
  const coordinator = new RefreshCoordinator<StoredSession | null>();

  const secure = (request: Request) => cfg.secureCookies ?? publicOrigin(cfg, request).startsWith("https:");
  const redirectUri = (request: Request) => cfg.redirectUri ?? `${publicOrigin(cfg, request)}${cfg.basePath}/callback`;
  const toSignIn = (request: Request, error?: string) => {
    const url = new URL(cfg.signInPath, publicOrigin(cfg, request));
    if (error) url.searchParams.set("error", error);
    return url.toString();
  };

  async function readStored(cookies: Map<string, string>): Promise<StoredSession | null> {
    const raw = readChunked(cookies, cfg.cookieName);
    if (raw === null) return null;

    const stored = await unseal<StoredSession>(raw, cfg.sessionSecret);
    if (!stored) cfg.logger.warn("[pontive] session cookie could not be read (sealed with another secret, or truncated)");

    return stored;
  }

  async function writeStored(cookies: Map<string, string>, stored: StoredSession, request: Request): Promise<string[]> {
    const sealed = await seal({ ...stored }, cfg.sessionSecret, cfg.sessionMaxAgeSeconds);

    return writeChunked(cookies, cfg.cookieName, sealed, { maxAge: cfg.sessionMaxAgeSeconds, secure: secure(request) });
  }

  function publicSession(stored: StoredSession): Session {
    const { refreshToken: _refreshToken, ...session } = stored;
    return session;
  }

  async function signIn(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const tx: SignInTransaction = {
      state: randomValue(),
      verifier: randomValue(),
      nonce: randomValue(),
      returnTo: safePath(url.searchParams.get("returnTo") ?? url.searchParams.get("next"), cfg.afterSignInPath),
    };

    const location = await authorizationUrl(client, cfg.fetch, {
      redirectUri: redirectUri(request),
      scopes: cfg.scopes,
      state: tx.state,
      nonce: tx.nonce,
      codeChallenge: await pkceChallenge(tx.verifier),
      prompt: cfg.prompt,
    });

    const sealed = await seal({ ...tx }, cfg.sessionSecret, TRANSACTION_MAX_AGE);

    return redirect(location, [serializeCookie(txCookie, sealed, { maxAge: TRANSACTION_MAX_AGE, secure: secure(request) })]);
  }

  async function callback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cookies = parseCookies(request.headers.get("cookie"));
    // Single use, whatever happens next.
    const setCookies = [serializeCookie(txCookie, "", { maxAge: 0, secure: secure(request) })];

    const issuerError = url.searchParams.get("error");
    if (issuerError) return redirect(toSignIn(request, issuerError), setCookies);

    const raw = cookies.get(txCookie);
    const tx = raw ? await unseal<SignInTransaction>(raw, cfg.sessionSecret) : null;
    const code = url.searchParams.get("code");

    if (!tx || !code || url.searchParams.get("state") !== tx.state) {
      return redirect(toSignIn(request, "invalid_state"), setCookies);
    }

    try {
      const tokens = await exchangeCode(client, cfg.fetch, {
        code,
        codeVerifier: tx.verifier,
        redirectUri: redirectUri(request),
      });
      if (!tokens.id_token) throw new Error("the token response carried no id_token; is the openid scope requested?");

      const claims = await verifyIdToken(client, cfg.fetch, tokens.id_token, tx.nonce);
      const stored: StoredSession = {
        user: userFrom(claims),
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: expiresAtFrom(tokens),
        sessionId: typeof claims.sid === "string" ? claims.sid : undefined,
      };

      setCookies.push(...(await writeStored(cookies, stored, request)));
    } catch (err) {
      cfg.logger.warn("[pontive] sign-in failed:", err instanceof Error ? err.message : String(err));
      return redirect(toSignIn(request, "exchange_failed"), setCookies);
    }

    return redirect(new URL(tx.returnTo, publicOrigin(cfg, request)).toString(), setCookies);
  }

  async function signOut(request: Request): Promise<Response> {
    const cookies = parseCookies(request.headers.get("cookie"));
    // Read before clearing: the session holds the sid the issuer's logout needs.
    const stored = await readStored(cookies);
    const setCookies = clearChunked(cookies, cfg.cookieName, secure(request));

    let location = toSignIn(request);
    try {
      location =
        (await endSessionUrl(client, cfg.fetch, {
          postLogoutRedirectUri: toSignIn(request),
          sessionId: stored?.sessionId,
        })) ?? location;
    } catch (err) {
      // An unreachable issuer must not stop the local sign-out.
      cfg.logger.warn("[pontive] could not reach the issuer to end its session:", err instanceof Error ? err.message : String(err));
    }

    return redirect(location, setCookies);
  }

  /**
   * Spends the refresh token once, returning the refreshed session, or null
   * when the issuer refused it for good. Anything transient throws instead, so
   * the coordinator does not hand a passing failure to other requests.
   */
  async function refreshStored(stored: StoredSession): Promise<StoredSession | null> {
    try {
      const tokens = await refreshTokens(client, cfg.fetch, stored.refreshToken!);

      return {
        ...stored,
        accessToken: tokens.access_token,
        // A response without one means rotation is off: the token in hand is still current.
        refreshToken: tokens.refresh_token ?? stored.refreshToken,
        expiresAt: expiresAtFrom(tokens),
      };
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

      return null;
    },

    async getSession(cookieHeader) {
      const stored = await readStored(parseCookies(cookieHeader));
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
        const setCookies = clearChunked(cookies, cfg.cookieName, secure(request));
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
