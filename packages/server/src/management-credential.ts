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

const trimSlash = (value: string) => value.replace(/\/+$/, "");

/**
 * A function that returns a management API bearer token for `credential`.
 * Client credentials are exchanged at `issuer` for the management API's
 * audience (`{managementUrl}/mgmt`) and the token is reused until a minute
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
      resource: `${trimSlash(managementUrl)}/mgmt`,
    });
    cached = { value: res.access_token, until: Date.now() + ((res.expires_in ?? 300) - 60) * 1000 };
    return res.access_token;
  };
}
