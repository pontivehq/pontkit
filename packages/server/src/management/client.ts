import { AI } from "../ai/client";
import { OnUnavailableMemory } from "../transactions/availability";
import { BackgroundQueue } from "../transactions/background";
import { Authz } from "../resource-filter/authz";
import { Transactions } from "../transactions/transactions";
import { managementAudience, managementBase, secretKeyRegion } from "../management-credential";
import { processEnv, type Env } from "../env";
import { Core, tokenSource, type Host } from "./core";
import { PontiveNamespaces } from "./generated/namespaces";
import { CustomerCache, Entitlements, Usage, UsageBatcher } from "./usage";

export { secretKeyRegion };

/**
 * How a {@link Pontive} client authenticates and where it sends its calls.
 * Every field is optional: one left out falls back to its environment
 * variable, so `new Pontive()` works with `PONTIVE_SECRET_KEY` set.
 */
export interface PontiveOptions {
  /** The instance's secret key, `pontive_sk_…`. Default: `PONTIVE_SECRET_KEY`. */
  secretKey?: string;
  /**
   * A bearer token, or a function returning one, for a caller that manages
   * its own: a management token, or a user's me token for `pontive.me`.
   */
  token?: string | (() => string | Promise<string>);
  /** A service account's client id; with `clientSecret`, exchanged at `issuer` for a management token. */
  clientId?: string;
  /** A service account's client secret. */
  clientSecret?: string;
  /**
   * The instance's issuer: where client credentials are exchanged, and the
   * auth domain that serves `pontive.me` (the signed-in user's own routes,
   * called with that user's me token). Default: `PONTIVE_ISSUER`.
   */
  issuer?: string;
  /**
   * The instance's region (`us`, `eu`, `au`): it picks `api.{region}.pontive.com`
   * and its `authz.` and `ingest.` hosts. Default: the region a secret key
   * names, then `PONTIVE_REGION`, then the region in the issuer's host.
   */
  region?: string;
  /** Overrides the management API's base, for a proxy or another Pontive deployment. Default: `PONTIVE_MANAGEMENT_URL`. */
  managementUrl?: string;
  /** Overrides the authorization host. Default: `managementUrl` with its `api.` label replaced by `authz.`. */
  authzUrl?: string;
  /** Overrides the usage ingestion host. Default: `managementUrl` with its `api.` label replaced by `ingest.`. */
  ingestUrl?: string;
  /** Sent as `X-Pontive-Instance-ID`; a secret key names its own instance and needs none. Default: `PONTIVE_INSTANCE_ID`. */
  instanceId?: string;
  /** How many times a failed call is retried: a 429, a 5xx or a network error, when it is safe to repeat. Default 2. */
  maxRetries?: number;
  /** Milliseconds each attempt may take. Default 60000. */
  timeout?: number;
  /** The `fetch` to send with. Default: the global one. */
  fetch?: typeof fetch;
  /** The environment to fall back to. Default: `process.env`. */
  env?: Env;
}

function issuerRegion(issuer: string | undefined): string | undefined {
  if (!issuer) return undefined;
  try {
    return /(?:^|\.)auth\.([a-z0-9]+)\./i.exec(new URL(issuer).hostname)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/** `base` with its leading `api.` label replaced: the authz and ingest hosts beside the management API. */
function sibling(base: string, label: string): string {
  try {
    const url = new URL(base);
    if (!url.hostname.toLowerCase().startsWith("api.")) return base;
    url.hostname = `${label}.${url.hostname.slice(4)}`;
    return url.origin;
  } catch {
    return base;
  }
}

function origin(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

const trim = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined);
const trimSlash = (v: string): string => v.replace(/\/+$/, "");

function inBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== "undefined" && typeof g.document !== "undefined";
}

/**
 * A client for Pontive's management API, and its authorization and usage
 * ingestion hosts. Namespaces follow the API: `pontive.users`,
 * `pontive.organizations`, `pontive.billing.invoices`, …; method names follow
 * its operation ids.
 *
 * ```ts
 * const pontive = new Pontive({ secretKey: process.env.PONTIVE_SECRET_KEY });
 * const user = await pontive.users.get("user_…");
 * for await (const org of pontive.organizations.list()) console.log(org.name);
 * ```
 *
 * Server-side only: a secret key or client secret never belongs in a browser,
 * and the constructor refuses one there.
 */
export class Pontive extends PontiveNamespaces {
  /**
   * Usage events, batched: `track` for a Customer you name, `fromToken` for
   * usage attributed from a verified token (pontive-spec 33, *SDK*).
   * `close()` it as the process shuts down.
   */
  readonly usage: Usage;
  /** Checks and consumes attributed from a verified token: `fromToken` (pontive-spec 53 §8). */
  readonly entitlements: Entitlements;
  /**
   * A transaction's authorization, one decision for a paid call
   * (pontive-spec 56 §6.1): the generated `authorize`, and
   * `requireAndConsume` and `requireAndHold` over it, which throw on a
   * refusal and settle or release holds off the response path. `close()` it
   * as the process shuts down.
   */
  declare readonly transactions: Transactions;
  /**
   * Authorization on the authz host (pontive-spec 08, 60): the generated
   * AuthZEN decisions and searches, and `filter`, a resource filter for your
   * own copy of your organizations and resources, as SQL.
   */
  declare readonly authz: Authz;
  /**
   * The metered LLM client (pontive-spec 57 §7.3): a `fetch` for the OpenAI
   * and Anthropic SDKs that holds each call's worst case, refuses what the
   * Customer cannot pay, and settles the usage off the response path. Its
   * types and errors are in `@pontive/server/ai`. Shares `transactions`'
   * background queue: `close()` either as the process shuts down.
   */
  readonly ai: AI;

  constructor(options: PontiveOptions = {}) {
    const env = options.env ?? processEnv();
    const secretKey = options.secretKey ?? trim(env.PONTIVE_SECRET_KEY);
    const issuer = options.issuer ?? trim(env.PONTIVE_ISSUER);
    const hasClientCredentials = !!(options.clientId && options.clientSecret);
    if (!options.token && !secretKey && !hasClientCredentials) {
      throw new Error("pontive: no credential: pass secretKey, token, or clientId and clientSecret, or set PONTIVE_SECRET_KEY");
    }
    if ((secretKey || options.clientSecret) && inBrowser()) {
      throw new Error("pontive: a secret key or client secret must never reach a browser; call the management API from your server");
    }
    if (!options.token && !secretKey && !issuer) {
      throw new Error("pontive: client credentials need the issuer to exchange them at: pass issuer or set PONTIVE_ISSUER");
    }

    let managementUrl = options.managementUrl ?? trim(env.PONTIVE_MANAGEMENT_URL);
    if (!managementUrl) {
      const region =
        options.region ??
        (secretKey && !options.token ? secretKeyRegion(secretKey) : undefined) ??
        trim(env.PONTIVE_REGION) ??
        issuerRegion(issuer);
      if (region) managementUrl = `https://api.${region}.pontive.com`;
      // A me token for pontive.me on a custom auth domain needs no region.
      else if (!(options.token && issuer)) {
        throw new Error("pontive: no region: pass region or managementUrl, or use a secret key, which names its region");
      }
    }
    const base = managementUrl ? managementBase(managementUrl) : "";
    const hosts: Record<Host, string> = {
      api: base,
      authz: options.authzUrl ? trimSlash(options.authzUrl) : base && sibling(base, "authz"),
      ingest: options.ingestUrl ? trimSlash(options.ingestUrl) : base && sibling(base, "ingest"),
      auth: origin(issuer),
    };
    const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    const tokens = tokenSource({
      token: options.token ?? secretKey,
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      issuer,
      audience: managementAudience(base),
      fetch: fetchImpl,
    });
    super(
      new Core({
        hosts,
        token: tokens.token,
        invalidate: tokens.invalidate,
        instanceId: options.instanceId ?? trim(env.PONTIVE_INSTANCE_ID),
        maxRetries: Math.max(options.maxRetries ?? 2, 0),
        timeout: options.timeout ?? 60_000,
        fetch: fetchImpl,
      }),
    );
    const customers = new CustomerCache((params) => this.billing.entitlements.getCustomer(params));
    this.usage = new Usage(
      new UsageBatcher((events) => this.billing.usage.createEvents(events)),
      customers,
    );
    // The last on_unavailable seen per Customer and feature, fed by every entitlement answer (pontive-spec 56 §5.8).
    const memory = new OnUnavailableMemory();
    const entitlements = {
      check: (body, opts) => this.billing.entitlements.check(body, opts),
      consume: (body, opts) => this.billing.entitlements.consume(body, opts),
    } satisfies ConstructorParameters<typeof Entitlements>[1];
    this.entitlements = new Entitlements(customers, entitlements, memory);
    const holds = this.billing.entitlements.holds;
    const holdsApi = {
      create: (body, opts) => holds.create(body, opts),
      settle: (holdId, body, opts) => holds.settle(holdId, body, opts),
      release: (holdId, opts) => holds.release(holdId, opts),
      releaseByTransaction: (body, opts) => holds.releaseByTransaction(body, opts),
    } satisfies ConstructorParameters<typeof AI>[0]["holds"];
    // One queue for every settle and release, so a shutdown that closes either client sends them all.
    const queue = new BackgroundQueue();
    this.transactions = new Transactions(this.core, { entitlements: { ...entitlements, holds: holdsApi }, memory, queue });
    this.authz = new Authz(this.core);
    this.ai = new AI({ holds: holdsApi, consume: entitlements.consume, memory, queue });
  }
}
