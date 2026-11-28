import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

/**
 * The OIDC relying-party calls: discovery, PKCE, the two token grants and
 * id_token verification. Standard OIDC only, so any compliant issuer works.
 */

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

export interface ClientCredentials {
  issuer: string;
  clientId: string;
  clientSecret?: string;
}

/** An error from the token endpoint, carrying its OAuth code. */
export class TokenEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    description: string,
  ) {
    super(`token endpoint ${status} ${code}: ${description}`);
  }
}

type Fetch = typeof fetch;

const JWKS_TTL_MS = 10 * 60 * 1000;

const discoveries = new Map<string, Promise<Discovery>>();
const jwksCache = new Map<string, { at: number; set: ReturnType<typeof createLocalJWKSet> }>();

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function discover(issuer: string, fetchImpl: Fetch): Promise<Discovery> {
  const key = trimSlash(issuer);
  let pending = discoveries.get(key);

  if (!pending) {
    pending = fetchImpl(`${key}/.well-known/openid-configuration`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`OIDC discovery failed for ${key}: ${res.status}`);
        return (await res.json()) as Discovery;
      })
      .catch((err: unknown) => {
        // A failure is not cached: the next request retries.
        discoveries.delete(key);
        throw err;
      });
    discoveries.set(key, pending);
  }

  return pending;
}

async function jwks(uri: string, fetchImpl: Fetch, force: boolean): Promise<ReturnType<typeof createLocalJWKSet>> {
  const cached = jwksCache.get(uri);
  if (cached && !force && Date.now() - cached.at < JWKS_TTL_MS) return cached.set;

  const res = await fetchImpl(uri);
  if (!res.ok) throw new Error(`JWKS fetch failed for ${uri}: ${res.status}`);

  const set = createLocalJWKSet((await res.json()) as JSONWebKeySet);
  jwksCache.set(uri, { at: Date.now(), set });

  return set;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random, URL-safe value for state, nonce and the PKCE verifier. */
export function randomValue(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));

  return base64url(new Uint8Array(digest));
}

/** Hex SHA-256, for keying state by a secret without holding the secret. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function authorizationUrl(
  client: ClientCredentials,
  fetchImpl: Fetch,
  input: {
    redirectUri: string;
    scopes: string;
    state: string;
    nonce: string;
    codeChallenge: string;
    prompt?: string;
    organizationId?: string;
    loginHint?: string;
  },
): Promise<string> {
  const disc = await discover(client.issuer, fetchImpl);
  const url = new URL(disc.authorization_endpoint);

  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("scope", input.scopes);
  url.searchParams.set("state", input.state);
  url.searchParams.set("nonce", input.nonce);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (input.prompt) url.searchParams.set("prompt", input.prompt);
  if (input.organizationId) url.searchParams.set("organization_id", input.organizationId);
  if (input.loginHint) url.searchParams.set("login_hint", input.loginHint);

  return url.toString();
}

/**
 * A token-endpoint call. A confidential client authenticates with HTTP Basic
 * (RFC 6749 §2.3.1); `client_id` is always in the form too, which a public
 * client needs and a confidential one is allowed.
 */
async function tokenRequest(
  client: ClientCredentials,
  fetchImpl: Fetch,
  params: Record<string, string>,
): Promise<TokenResponse> {
  const disc = await discover(client.issuer, fetchImpl);
  const body = new URLSearchParams(params);
  body.set("client_id", client.clientId);

  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.clientSecret) {
    const credentials = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`;
    headers.authorization = `Basic ${btoa(credentials)}`;
  }

  const res = await fetchImpl(disc.token_endpoint, { method: "POST", headers, body });
  if (!res.ok) {
    let code = "unknown_error";
    let description = "";

    try {
      const err = (await res.json()) as { error?: string; error_description?: string };
      code = err.error ?? code;
      description = err.error_description ?? "";
    } catch {
      // Not JSON; the status says enough.
    }

    throw new TokenEndpointError(res.status, code, description);
  }

  return (await res.json()) as TokenResponse;
}

export function exchangeCode(
  client: ClientCredentials,
  fetchImpl: Fetch,
  input: { code: string; codeVerifier: string; redirectUri: string },
): Promise<TokenResponse> {
  return tokenRequest(client, fetchImpl, {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
  });
}

export function refreshTokens(
  client: ClientCredentials,
  fetchImpl: Fetch,
  refreshToken: string,
  organizationId?: string,
): Promise<TokenResponse> {
  return tokenRequest(client, fetchImpl, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    // Switches the session to that organization; see switchOrganization.
    ...(organizationId ? { organization_id: organizationId } : {}),
  });
}

/** A client_credentials grant, e.g. with `resource` naming the API the token is for (RFC 8707). */
export function clientCredentialsToken(
  client: ClientCredentials,
  fetchImpl: Fetch,
  params: Record<string, string>,
): Promise<TokenResponse> {
  return tokenRequest(client, fetchImpl, { grant_type: "client_credentials", ...params });
}

/**
 * Verifies a JWT the issuer signed for this app: signature, issuer, audience
 * and expiry. A key the cached set does not know refetches the set once, which
 * is how a key rotation at the issuer is picked up without waiting out the
 * cache.
 */
export async function verifyJwt(client: ClientCredentials, fetchImpl: Fetch, token: string): Promise<JWTPayload> {
  const disc = await discover(client.issuer, fetchImpl);
  const options = { issuer: disc.issuer, audience: client.clientId };

  try {
    return (await jwtVerify(token, await jwks(disc.jwks_uri, fetchImpl, false), options)).payload;
  } catch (err) {
    if ((err as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") throw err;
    return (await jwtVerify(token, await jwks(disc.jwks_uri, fetchImpl, true), options)).payload;
  }
}

/** Verifies an id_token as verifyJwt does, plus the nonce of the sign-in it answers. */
export async function verifyIdToken(
  client: ClientCredentials,
  fetchImpl: Fetch,
  idToken: string,
  nonce: string,
): Promise<JWTPayload> {
  const payload = await verifyJwt(client, fetchImpl, idToken);
  if (payload.nonce !== nonce) throw new Error("id_token nonce does not match the sign-in request");

  return payload;
}

/**
 * The user's profile claims (OIDC Core §5.3), for an access token that carries
 * none of its own. Null when the issuer offers no userinfo endpoint; throws
 * when it refuses.
 */
export async function userInfo(
  client: ClientCredentials,
  fetchImpl: Fetch,
  accessToken: string,
): Promise<Record<string, unknown> | null> {
  const disc = await discover(client.issuer, fetchImpl);
  if (!disc.userinfo_endpoint) return null;

  const res = await fetchImpl(disc.userinfo_endpoint, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`userinfo ${res.status}`);

  return (await res.json()) as Record<string, unknown>;
}

/** RP-initiated logout (OIDC RP-Initiated Logout 1.0), or null when the issuer offers none. */
export async function endSessionUrl(
  client: ClientCredentials,
  fetchImpl: Fetch,
  input: { postLogoutRedirectUri: string; sessionId?: string },
): Promise<string | null> {
  const disc = await discover(client.issuer, fetchImpl);
  if (!disc.end_session_endpoint) return null;

  const url = new URL(disc.end_session_endpoint);
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("post_logout_redirect_uri", input.postLogoutRedirectUri);
  // logout_hint is what lets the issuer end its session without asking "Sign
  // out?": only an app holding tokens from that session knows the sid.
  if (input.sessionId) url.searchParams.set("logout_hint", input.sessionId);

  return url.toString();
}

/** For tests: forget cached discovery documents and key sets. */
export function resetOidcCaches(): void {
  discoveries.clear();
  jwksCache.clear();
}
