import { clientCredentialsToken } from "./oidc";

/**
 * How a server gets a management API token: a token, a function returning
 * one, or the client credentials of a service account (exchanged at the
 * issuer for a management-audience token, and reused until it is about to
 * expire).
 */
export type ManagementCredential =
  | string
  | (() => string | Promise<string>)
  | { clientId: string; clientSecret: string };

/** The region a secret key names: `pontive_sk_us_…` or `pontive_sk_sandbox_us_…` → `us`. */
export function secretKeyRegion(key: string): string | undefined {
  return /^pontive_sk_(?:sandbox_)?([a-z]{2})_/.exec(key.trim())?.[1];
}

/**
 * The management API's base for a configured `managementUrl`: its origin and
 * any gateway path, without a trailing slash and without a `/v1`, `/mgmt` or
 * `/mgmt/v1` suffix (as pontkit-core and oidc-client read `apiBaseUrl`). The
 * routes are built on it (`{base}/v1/…`, api-route-review D12), so
 * `https://api.us.pontive.com` and `…/v1` configure the same API. Query and
 * fragment are dropped.
 */
export function managementBase(managementUrl: string): string {
  const raw = managementUrl.trim();
  let base = raw;
  try {
    const url = new URL(raw);
    base = `${url.origin}${url.pathname}`;
  } catch {
    // Not an absolute URL: trimmed as given.
  }
  return base.replace(/\/+$/, "").replace(/\/(mgmt(\/v1)?|v1)$/, "");
}

/**
 * The management API's audience for a configured `managementUrl`: its origin,
 * `https://api.us.pontive.com`, with no path and no trailing slash, whatever
 * path the URL carries (api-route-review D51; pontive-core's
 * `directory.ManagementAudience` and oidc-client's `managementAudience()`
 * derive it the same way). A value that is not an absolute URL is returned
 * trimmed, so the token request fails visibly.
 */
export function managementAudience(managementUrl: string): string {
  const raw = managementUrl.trim();
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/**
 * A function that returns a management API bearer token for `credential`.
 * Client credentials are exchanged at `issuer` for the management API's
 * audience (`managementAudience(managementUrl)`) and the token is reused until
 * a minute before it expires.
 */
export function managementTokenSource(input: {
  credential: ManagementCredential;
  managementUrl: string;
  issuer?: string;
  fetch: typeof fetch;
}): () => Promise<string> {
  const { credential, managementUrl } = input;
  let cached: { value: string; until: number } | undefined;

  return async () => {
    if (typeof credential === "string") return credential;
    if (typeof credential === "function") return credential();
    if (cached && Date.now() < cached.until) return cached.value;
    if (!input.issuer) throw new Error("pontive: client credentials need the issuer to exchange them at");

    const res = await clientCredentialsToken({ issuer: input.issuer, ...credential }, input.fetch, {
      resource: managementAudience(managementUrl),
    });
    cached = { value: res.access_token, until: Date.now() + ((res.expires_in ?? 300) - 60) * 1000 };
    return res.access_token;
  };
}
