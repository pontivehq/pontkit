import type { ServerAuthConfig } from "./config";

/**
 * The environment contract (pontive-spec 47 §6.1): the variables the SDK falls
 * back to when the app does not pass a field. Explicit config always wins.
 *
 * | Variable                 | Holds                                              |
 * | ------------------------ | -------------------------------------------------- |
 * | `PONTIVE_ISSUER`         | the instance's issuer (its auth domain origin)     |
 * | `PONTIVE_CLIENT_ID`      | the app's id                                       |
 * | `PONTIVE_CLIENT_SECRET`  | a confidential (`web`) app's client secret         |
 * | `PONTIVE_SESSION_SECRET` | 32+ random characters, generated locally           |
 * | `PONTIVE_SECRET_KEY`     | the instance's secret key (management calls; not read here) |
 * | `PONTIVE_INSTANCE_ID`    | the instance's id (not secret; not read here)      |
 * | `PONTIVE_MANAGEMENT_URL` | overrides the management API's base (`Pontive`)    |
 * | `PONTIVE_PROXY_HOPS`     | proxies in front of the app's server (`proxyHops`) |
 *
 * And for keyless mode (§6.2): `PONTIVE_KEYLESS` (`0` turns it off),
 * `PONTIVE_API_URL` (where the provisioning routes live, default
 * `https://api.pontive.com`) and `PONTIVE_REGION` (the region to provision in;
 * default: the one nearest the caller).
 */
export const PONTIVE_ENV = {
  issuer: "PONTIVE_ISSUER",
  clientId: "PONTIVE_CLIENT_ID",
  clientSecret: "PONTIVE_CLIENT_SECRET",
  sessionSecret: "PONTIVE_SESSION_SECRET",
  secretKey: "PONTIVE_SECRET_KEY",
  instanceId: "PONTIVE_INSTANCE_ID",
  managementUrl: "PONTIVE_MANAGEMENT_URL",
  apiUrl: "PONTIVE_API_URL",
  region: "PONTIVE_REGION",
  keyless: "PONTIVE_KEYLESS",
  proxyHops: "PONTIVE_PROXY_HOPS",
} as const;

export type Env = Readonly<Record<string, string | undefined>>;

/** `process.env`, or nothing where there is no `process` (a browser, some edge runtimes). */
export function processEnv(): Env {
  try {
    return (globalThis as { process?: { env?: Env } }).process?.env ?? {};
  } catch {
    return {};
  }
}

const nonEmpty = (value: string | undefined): string | undefined => (value && value.trim() ? value.trim() : undefined);

/** A variable's number, or NaN for anything else, which the config then refuses with its name. */
const numberFrom = (value: string | undefined): number | undefined => (value === undefined ? undefined : Number(value));

/** The config with every field the app left out taken from the environment. */
export function withEnvFallback(config: ServerAuthConfig, env: Env = processEnv()): ServerAuthConfig {
  return {
    ...config,
    issuer: config.issuer || nonEmpty(env[PONTIVE_ENV.issuer]),
    clientId: config.clientId || nonEmpty(env[PONTIVE_ENV.clientId]),
    clientSecret: config.clientSecret || nonEmpty(env[PONTIVE_ENV.clientSecret]),
    sessionSecret: config.sessionSecret || nonEmpty(env[PONTIVE_ENV.sessionSecret]),
    proxyHops: config.proxyHops ?? numberFrom(nonEmpty(env[PONTIVE_ENV.proxyHops])),
  };
}

/** `NODE_ENV === "development"`: `next dev`, `vite`, and the like. Never a production build. */
export function isDevelopment(env: Env = processEnv()): boolean {
  return env.NODE_ENV === "development";
}

/**
 * Whether keyless mode applies (pontive-spec 47 §6.2, decision E3): in
 * development only, with no issuer passed or in `PONTIVE_ISSUER`, unless
 * `PONTIVE_KEYLESS=0`. Anywhere else a missing issuer is the usual
 * `issuer is required` error.
 */
export function keylessApplies(config: ServerAuthConfig, env: Env = processEnv()): boolean {
  return isDevelopment(env) && !config.issuer && env[PONTIVE_ENV.keyless]?.trim() !== "0";
}
