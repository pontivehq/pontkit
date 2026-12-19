import type { ServerAuthConfig } from "@pontive/server";

/**
 * `runtimeConfig.pontive`, as the module writes it. The credentials are
 * empty by default, set at runtime by `NUXT_PONTIVE_ISSUER`,
 * `NUXT_PONTIVE_CLIENT_ID`, `NUXT_PONTIVE_CLIENT_SECRET`,
 * `NUXT_PONTIVE_SESSION_SECRET` and `NUXT_PONTIVE_API_RESOURCE`; left empty,
 * the `PONTIVE_*` variables are read, the dashboard's and `pontive init`'s.
 */
export interface PontiveRuntimeConfig {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  sessionSecret?: string;
  basePath?: string;
  signInPath?: string;
  signUpPath?: string;
  afterSignInPath?: string;
  afterSignOutPath?: string;
  api?: { resource?: string; scopes?: string[] };
}

const set = (value: string | undefined): string | undefined => (value && value.trim() ? value.trim() : undefined);

type Env = Readonly<Record<string, string | undefined>>;

/** `process.env`, or nothing where there is no `process`. */
function processEnv(): Env {
  return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
}

/**
 * `createServerAuth()`'s config from the runtime config: what is empty is left
 * to the `PONTIVE_*` variables. The API sign-in asks a token for is
 * `api.resource`, else `PONTIVE_API_IDENTIFIER`, so `nuxt.config.ts` names
 * only its scopes, and no `process.env`.
 */
export function serverAuthConfig(config: PontiveRuntimeConfig = {}, env: Env = processEnv()): ServerAuthConfig {
  const resource = set(config.api?.resource) ?? set(env.PONTIVE_API_IDENTIFIER);
  return {
    issuer: set(config.issuer),
    clientId: set(config.clientId),
    clientSecret: set(config.clientSecret),
    sessionSecret: set(config.sessionSecret),
    basePath: set(config.basePath),
    signInPath: set(config.signInPath),
    signUpPath: set(config.signUpPath),
    afterSignInPath: set(config.afterSignInPath),
    afterSignOutPath: set(config.afterSignOutPath),
    ...(resource ? { api: { resource, scopes: config.api?.scopes?.filter(Boolean) } } : {}),
  };
}
