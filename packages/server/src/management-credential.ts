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

/**
 * The management API's base for a configured `managementUrl`: its origin and
 * any gateway path, without a trailing slash and without a `/v1`, `/mgmt` or
 * `/mgmt/v1` suffix (as pontkit-core and oidc-client read `apiBaseUrl`). The
 * routes (`{base}/v1/…`, api-route-review D12) and the audience
 * (`{base}/mgmt`) are both built on it, so `https://api.us.pontive.com`,
 * `…/v1` and `…/mgmt` configure the same API. Query and fragment are dropped.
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
 * A function that returns a management API bearer token for `credential`.
 * Client credentials are exchanged at `issuer` for the management API's
 * audience (`{managementBase(managementUrl)}/mgmt`) and the token is reused until a minute
 * before it expires.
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
      resource: `${managementBase(managementUrl)}/mgmt`,
    });
    cached = { value: res.access_token, until: Date.now() + ((res.expires_in ?? 300) - 60) * 1000 };
    return res.access_token;
  };
}
