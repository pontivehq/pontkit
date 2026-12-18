import type { JWTPayload } from "jose";

import type { ResolvedConfig } from "./config";
import { parseCookies } from "./cookies";
import { sha256Hex, userInfo, verifyJwt, type ClientCredentials } from "./oidc";
import { organizationFromClaims, SWITCH_ORGANIZATION_ROUTE } from "./organization";
import type { CoreAuth, RefreshOutcome, Session, SessionUser } from "./server-auth";

/**
 * Server-side sessions for an app whose browser holds the session: a regular
 * app, or a public oauth app, on the browser SDK.
 *
 * The browser SDK signs the user in and is the only thing that ever spends the
 * refresh token. The auth server, reached through the auth proxy on this app's
 * origin, keeps an HttpOnly cookie holding the current access token. The server
 * reads and verifies that cookie, and nothing more — so there is exactly one
 * refresher per session, and rotation never sees a token spent twice.
 *
 * When a page navigation arrives with no live access token but with the
 * session marker, the access token has lapsed while the user is still signed
 * in (the tab was closed, or idle past its refresh). The browser is sent
 * through the auth server's session handshake, which renews the cookies and
 * brings it straight back.
 */

/** The access token, written by the auth server wherever it writes the refresh cookie. */
export const ACCESS_COOKIE = "__Host-pontive_access";
/** The readable marker: the browser holds a refresh token. */
export const SESSION_HINT_COOKIE = "__Secure-pontive_session_state";

function userFrom(claims: Record<string, unknown>): SessionUser {
  const str = (key: string) => (typeof claims[key] === "string" ? (claims[key] as string) : undefined);

  return {
    id: str("sub") ?? "",
    email: str("email"),
    name: str("name") ?? str("email"),
    username: str("preferred_username"),
    picture: str("picture"),
    emailVerified: claims.email_verified === true,
  };
}

export function createBrowserAuth(cfg: ResolvedConfig): CoreAuth {
  const client: ClientCredentials = { issuer: cfg.issuer, clientId: cfg.clientId };

  // Profiles by access token, until the token expires. An access token carries
  // who the user is (sub) but not their email or name, so the profile comes
  // from userinfo — once per token per process, not once per request. Keyed by
  // a hash so the map never holds a live credential.
  const profiles = new Map<string, { expiresAt: number; profile: Promise<Record<string, unknown> | null> }>();

  function sweep(now: number) {
    for (const [key, entry] of profiles) {
      if (entry.expiresAt <= now) profiles.delete(key);
    }
  }

  async function profileFor(token: string, expiresAt: number): Promise<Record<string, unknown> | null> {
    const now = Date.now();
    sweep(now);

    const key = await sha256Hex(token);
    const cached = profiles.get(key);
    if (cached) return cached.profile;

    const profile = userInfo(client, cfg.fetch, token).catch((err: unknown) => {
      // The session is valid without a profile: fall back to what the token
      // says, and let the next request try again.
      profiles.delete(key);
      cfg.logger.warn("[pontive] could not read the user's profile:", err instanceof Error ? err.message : String(err));
      return null;
    });
    profiles.set(key, { expiresAt, profile });

    return profile;
  }

  async function read(cookieHeader: string | null | undefined): Promise<Session | null> {
    const token = parseCookies(cookieHeader).get(ACCESS_COOKIE);
    if (!token) return null;

    let claims: JWTPayload;
    try {
      // Addressed to the app, or to its API when it signs in for one.
      claims = await verifyJwt(client, cfg.fetch, token, cfg.resource ? [cfg.resource] : []);
    } catch (err) {
      // An expired token is the ordinary case — the handshake renews it — and
      // not worth a warning. Anything else is.
      if ((err as { code?: string }).code !== "ERR_JWT_EXPIRED") {
        cfg.logger.warn("[pontive] access token cookie refused:", err instanceof Error ? err.message : String(err));
      }

      return null;
    }

    const expiresAt = (claims.exp ?? 0) * 1000;
    const profile = await profileFor(token, expiresAt);

    return {
      // The token's own claims win for sub: the profile describes the user the
      // token names, never another one.
      user: userFrom({ ...profile, ...claims, sub: claims.sub }),
      accessToken: token,
      expiresAt,
      sessionId: typeof claims.sid === "string" ? claims.sid : undefined,
      organization: organizationFromClaims(claims),
      claims,
    };
  }

  return {
    // Sign-in and sign-out belong to the browser SDK's widgets in this mode.
    // Switching organization is the one route: the browser is sent through
    // the auth server's session handshake with the organization, which renews
    // its cookies into it — the browser stays the only thing that spends the
    // refresh token. A refused switch comes back with organization_error.
    async handle(request) {
      const url = new URL(request.url);
      if (url.pathname !== `${cfg.basePath}/${SWITCH_ORGANIZATION_ROUTE}`) return null;

      const organizationId = url.searchParams.get("organization_id");
      const returnTo = safeReturnPath(url.searchParams.get("returnTo"));

      // Same-origin paths, never absolute URLs built from request.url: behind a
      // proxy or in a container that is the server's own address (0.0.0.0:3000),
      // not the host the browser used. A route handler may answer with a
      // relative Location; the browser resolves it against the page it is on.
      if (!organizationId) return redirectTo(returnTo);

      const handshake = new URL(`${cfg.authPath}/oauth2/session`, url.origin);
      handshake.searchParams.set("client_id", cfg.clientId);
      handshake.searchParams.set("return_to", returnTo);
      handshake.searchParams.set("organization_id", organizationId);

      return redirectTo(handshake.pathname + handshake.search);
    },

    getSession: read,

    // Browser mode's widgets start their own flows, from the page.
    prepareFlow: async () => [],

    async refresh(request) {
      const cookieHeader = request.headers.get("cookie");
      const session = await read(cookieHeader);
      const outcome: RefreshOutcome = { session, setCookies: [], cookieHeader: cookieHeader ?? "" };

      if (session || !parseCookies(cookieHeader).has(SESSION_HINT_COOKIE)) return outcome;

      // Signed in, but the access token has lapsed. Never refreshed here: the
      // browser goes through the handshake, so the browser stays the only
      // thing that spends the refresh token.
      const url = new URL(request.url);
      const handshake = new URL(`${cfg.authPath}/oauth2/session`, url.origin);
      handshake.searchParams.set("client_id", cfg.clientId);
      handshake.searchParams.set("return_to", url.pathname + url.search);

      return { ...outcome, handshake: handshake.pathname + handshake.search };
    },
  };
}

/** Only a same-origin path may be returned to: no open redirect. */
function safeReturnPath(value: string | null): string {
  if (value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")) return value;
  return "/";
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
}
