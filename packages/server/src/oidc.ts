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
  /** RFC 9126 (pontive-spec 52 §3). */
  pushed_authorization_request_endpoint?: string;
  /** RFC 7009. */
  revocation_endpoint?: string;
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

/** A refusal from the pushed authorization request endpoint (RFC 9126 §2.3), carrying its OAuth code. */
export class PushedAuthorizationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly description: string,
  ) {
    super(`pushed authorization request ${status} ${code}: ${description}`);
  }
}

/** The issuer's discovery names no `pushed_authorization_request_endpoint`. */
export class PushedAuthorizationUnsupportedError extends Error {
  constructor(issuer: string) {
    super(`the issuer ${issuer} offers no pushed_authorization_request_endpoint in its discovery`);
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

/** What an authorization request names, sent as a URL (`authorizationUrl`) or pushed (`pushAuthorizationRequest`). */
export interface AuthorizationRequestInput {
  redirectUri: string;
  scopes: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  prompt?: string;
  organizationId?: string;
  loginHint?: string;
  /** The API the sign-in is for (RFC 8707), whose scopes are in `scopes`. */
  resource?: string;
  /**
   * The invitation the sign-in accepts: the `invite_token` an invitation's
   * link lands on the app's `initiate_login_uri` with. The issuer carries it
   * to the sign-in page, whose flow accepts the invitation.
   */
  inviteToken?: string;
}

/** The authorization request's parameters, in the order `authorizationUrl` has always sent them. */
function authorizationParams(client: ClientCredentials, input: AuthorizationRequestInput): URLSearchParams {
  const params = new URLSearchParams();

  params.set("response_type", "code");
  params.set("client_id", client.clientId);
  params.set("redirect_uri", input.redirectUri);
  params.set("scope", input.scopes);
  params.set("state", input.state);
  params.set("nonce", input.nonce);
  params.set("code_challenge", input.codeChallenge);
  params.set("code_challenge_method", "S256");
  if (input.prompt) params.set("prompt", input.prompt);
  if (input.organizationId) params.set("organization_id", input.organizationId);
  if (input.loginHint) params.set("login_hint", input.loginHint);
  if (input.resource) params.set("resource", input.resource);
  if (input.inviteToken) params.set("invite_token", input.inviteToken);

  return params;
}

export async function authorizationUrl(
  client: ClientCredentials,
  fetchImpl: Fetch,
  input: AuthorizationRequestInput,
): Promise<string> {
  const disc = await discover(client.issuer, fetchImpl);
  const url = new URL(disc.authorization_endpoint);

  authorizationParams(client, input).forEach((value, key) => url.searchParams.set(key, value));

  return url.toString();
}

/**
 * A confidential client authenticates with HTTP Basic (RFC 6749 §2.3.1), at
 * the token endpoint and wherever the issuer authenticates it as there.
 */
function clientAuthHeaders(client: ClientCredentials): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.clientSecret) {
    headers.authorization = basicCredentials(client.clientId, client.clientSecret);
  }

  return headers;
}

/** An HTTP Basic value for a client: its id and secret, each form-encoded first (RFC 6749 §2.3.1). */
export function basicCredentials(clientId: string, clientSecret: string): string {
  return `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`;
}

/** The OAuth error body of a refusal (RFC 6749 §5.2), or `unknown_error` when it has none. */
async function oauthError(res: Response): Promise<{ code: string; description: string }> {
  let code = "unknown_error";
  let description = "";

  try {
    const err = (await res.json()) as { error?: string; error_description?: string };
    code = err.error ?? code;
    description = err.error_description ?? "";
  } catch {
    // Not JSON; the status says enough.
  }

  return { code, description };
}

/**
 * Pushes an authorization request (RFC 9126; pontive-spec 52 §3): the same
 * parameters `authorizationUrl` sends, plus `auth_base_url`, posted to the
 * issuer's `pushed_authorization_request_endpoint` with the client's
 * credentials. Answers the `request_uri` a flow can start with, single use and
 * short-lived (`expires_in`).
 *
 * Throws `PushedAuthorizationUnsupportedError` when the issuer's discovery
 * names no such endpoint, and `PushedAuthorizationError` when it refuses.
 */
export async function pushAuthorizationRequest(
  client: ClientCredentials,
  fetchImpl: Fetch,
  input: AuthorizationRequestInput & { authBaseUrl?: string },
): Promise<{ request_uri: string; expires_in?: number }> {
  const disc = await discover(client.issuer, fetchImpl);
  if (!disc.pushed_authorization_request_endpoint) throw new PushedAuthorizationUnsupportedError(client.issuer);

  const body = authorizationParams(client, input);
  // Where this server forwards the frontend API: the flow's emailed links land
  // there (pontive-spec 52 §4), with no proxy path registered on the app.
  if (input.authBaseUrl) body.set("auth_base_url", input.authBaseUrl);

  const res = await fetchImpl(disc.pushed_authorization_request_endpoint, {
    method: "POST",
    headers: clientAuthHeaders(client),
    body,
  });
  if (!res.ok) {
    const { code, description } = await oauthError(res);
    throw new PushedAuthorizationError(res.status, code, description);
  }

  const answer = (await res.json()) as { request_uri?: unknown; expires_in?: unknown };
  if (typeof answer.request_uri !== "string" || answer.request_uri === "") {
    throw new PushedAuthorizationError(res.status, "invalid_response", "the answer carried no request_uri");
  }

  return {
    request_uri: answer.request_uri,
    ...(typeof answer.expires_in === "number" ? { expires_in: answer.expires_in } : {}),
  };
}

/**
 * Revokes a token (RFC 7009) with the client's credentials, answering the
 * endpoint's status, or null when the issuer's discovery names no
 * `revocation_endpoint`. RFC 7009 answers 200 for any token, so the status
 * only tells that the request was taken. A confidential app revoking its own
 * refresh token this way also ends the session it signed in embedded
 * (pontive-spec 52 §7).
 */
export async function revokeToken(
  client: ClientCredentials,
  fetchImpl: Fetch,
  token: string,
  tokenTypeHint: "refresh_token" | "access_token",
): Promise<number | null> {
  const disc = await discover(client.issuer, fetchImpl);
  if (!disc.revocation_endpoint) return null;

  const body = new URLSearchParams({ token, token_type_hint: tokenTypeHint, client_id: client.clientId });
  const res = await fetchImpl(disc.revocation_endpoint, { method: "POST", headers: clientAuthHeaders(client), body });

  return res.status;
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

  const res = await fetchImpl(disc.token_endpoint, { method: "POST", headers: clientAuthHeaders(client), body });
  if (!res.ok) {
    const { code, description } = await oauthError(res);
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
  options: { organizationId?: string; tokenOrganizationId?: string; resource?: string } = {},
): Promise<TokenResponse> {
  return tokenRequest(client, fetchImpl, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    // Switches the session to that organization; see switchOrganization.
    ...(options.organizationId ? { organization_id: options.organizationId } : {}),
    // The organization this one token acts in, the session staying in its own
    // (pontive-spec 66, P1).
    ...(options.tokenOrganizationId ? { token_organization_id: options.tokenOrganizationId } : {}),
    // A token for another audience (RFC 8707): a widget token, which leaves
    // the app's own access token as it is (pontive-spec 52 §15.3 item 1).
    ...(options.resource ? { resource: options.resource } : {}),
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
/**
 * Verifies a JWT from the issuer: its signature, `iss`, and an `aud` naming
 * the client or, when given, any of `audiences` (an access token for the API
 * the app signs in for).
 */
export async function verifyJwt(
  client: ClientCredentials,
  fetchImpl: Fetch,
  token: string,
  audiences: string[] = [],
): Promise<JWTPayload> {
  const disc = await discover(client.issuer, fetchImpl);
  const options = { issuer: disc.issuer, audience: [client.clientId, ...audiences] };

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
