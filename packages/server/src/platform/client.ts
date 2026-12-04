import { managementBase } from "../management-credential";
import { processEnv, type Env } from "../env";
import { Core, type Host } from "../management/core";
import { PontiveNamespaces } from "./generated/namespaces";

/** The platform API's host, unless overridden. */
export const PLATFORM_URL = "https://api.pontive.com";

/**
 * How a {@link PontivePlatform} client authenticates and where it sends its
 * calls. Every field is optional: one left out falls back to its environment
 * variable, so `new PontivePlatform()` works with `PONTIVE_WORKSPACE_KEY` or
 * `PONTIVE_ACCESS_TOKEN` set.
 */
export interface PontivePlatformOptions {
  /** A workspace secret key, `pontive_wsk_…`: CI, Terraform, provisioning. Default: `PONTIVE_WORKSPACE_KEY`. */
  workspaceKey?: string;
  /**
   * A personal access token, `pontive_pat_…`, for your own scripts, or any
   * bearer token (a function returning one) the caller manages. Default:
   * `PONTIVE_ACCESS_TOKEN`.
   */
  token?: string | (() => string | Promise<string>);
  /** Overrides the platform API's base, `https://api.pontive.com`. Default: `PONTIVE_PLATFORM_URL`. */
  platformUrl?: string;
  /** How many times a failed call is retried: a 429, a 5xx or a network error, when it is safe to repeat. Default 2. */
  maxRetries?: number;
  /** Milliseconds each attempt may take. Default 60000. */
  timeout?: number;
  /** The `fetch` to send with. Default: the global one. */
  fetch?: typeof fetch;
  /** The environment to fall back to. Default: `process.env`. */
  env?: Env;
}

const trim = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined);

function inBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== "undefined" && typeof g.document !== "undefined";
}

/**
 * A client for Pontive's platform API, `api.pontive.com`: the workspace, its
 * projects, instances, members, domains and webhooks, and the instances'
 * secret keys (pontive-spec 48). Namespaces follow the API:
 * `platform.projects`, `platform.instances`, `platform.workspaces.webhooks`, …
 *
 * ```ts
 * const platform = new PontivePlatform({ workspaceKey: process.env.PONTIVE_WORKSPACE_KEY });
 * const instance = await platform.instances.create({ project_id: "proj_…", environment: "non_production", name: "preview-42" });
 * const key = await platform.instances.createSecretKey(instance.id!, { name: "ci", role: "developer" });
 * ```
 *
 * A workspace key or personal access token reaches one workspace, with its
 * role there. Server-side only: the constructor refuses a credential in a
 * browser.
 */
export class PontivePlatform extends PontiveNamespaces {
  constructor(options: PontivePlatformOptions = {}) {
    const env = options.env ?? processEnv();
    const workspaceKey = options.workspaceKey ?? (options.token ? undefined : trim(env.PONTIVE_WORKSPACE_KEY));
    const token = options.token ?? (workspaceKey ? undefined : trim(env.PONTIVE_ACCESS_TOKEN));
    if (!workspaceKey && !token) {
      throw new Error(
        "pontive: no credential: pass workspaceKey or token, or set PONTIVE_WORKSPACE_KEY or PONTIVE_ACCESS_TOKEN",
      );
    }
    if (inBrowser()) {
      throw new Error("pontive: a workspace secret key or personal access token must never reach a browser; call the platform API from your server");
    }

    const base = managementBase(options.platformUrl ?? trim(env.PONTIVE_PLATFORM_URL) ?? PLATFORM_URL);
    const hosts: Record<Host, string> = { api: base, authz: "", ingest: "", auth: "" };
    const credential = workspaceKey ?? token!;
    super(
      new Core({
        hosts,
        token: async () => (typeof credential === "function" ? credential() : credential),
        invalidate: () => false,
        maxRetries: Math.max(options.maxRetries ?? 2, 0),
        timeout: options.timeout ?? 60_000,
        fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
      }),
    );
  }
}
