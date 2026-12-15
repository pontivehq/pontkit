// Which @pontive/pontkit-core release to load, asked of the platform.
//
// The platform decides which release a project's screens render with — one
// deployment default, an optional per-project canary — and publishes the answer
// at `GET /v1/frontend/runtime-config` on the project's auth server
// (pontive-spec/21-element-versioning-and-compatibility.md §9). This package
// reads it once, before importing the bundle, so an embedded widget renders
// with the same release the hosted login pages do. The build-time stamp
// (PONTKIT_CORE_VERSION) is the fallback when the answer cannot be read.
//
// The endpoint is reached under the provider's `domain` when that is a path on
// the app's own origin: a confidential app's SDK route (`/api/auth`, which
// forwards the frontend API, pontive-spec 52) or the auth proxy (`/__pontive`).
// Then through the auth proxy's default path (`/__pontive/v1/frontend/...`),
// and directly on `/v1/frontend/...` when the app itself runs on the auth
// domain. A host page can name a URL outright with
// `window.__pontRuntimeConfigUrl`.

/** The shape of GET /v1/frontend/runtime-config. */
export interface RuntimeConfig {
  pontkit_version: string;
  catalog_revision?: number;
  source?: string;
  assets?: { js: string; css: string };
  /**
   * Subresource-integrity hashes ("sha384-…") of the release's module and
   * stylesheet, recorded by the platform when the release was gated. When
   * present the loader passes them to the browser, which refuses bytes that
   * differ — from the platform origin or from any public CDN alike.
   */
  integrity?: { js: string; css: string };
}

/**
 * The runtime config the app's server read for the page (`@pontive/server`'s
 * `providerProps().runtimeConfig`, pontive-spec 52 §14.5, C1): the body as the
 * auth server sent it, and the URL it answers for on this page, the provider's
 * `domain` followed by `/v1/frontend/runtime-config`. Given it, the page asks
 * for neither: the loader picks the release from it, and pontkit-core's
 * provider reads the instance's branding and settings from it.
 */
export interface PageRuntimeConfig {
  url: string;
  body: unknown;
}

export const RUNTIME_CONFIG_PATHS = [
  "/__pontive/v1/frontend/runtime-config",
  "/v1/frontend/runtime-config",
] as const;

/** How long to wait for the platform before loading the stamped release. */
export const RUNTIME_CONFIG_TIMEOUT_MS = 1500;

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export interface FetchRuntimeConfigOptions {
  fetchImpl?: typeof fetch;
  urls?: readonly string[];
  timeoutMs?: number;
  /** The provider's `domain`: a path on this origin is tried first (see `runtimeConfigUrls`). */
  domain?: string;
}

/** Whether `value` names one release rather than a range or garbage. */
export function isExactVersion(value: unknown): value is string {
  return typeof value === "string" && EXACT_VERSION.test(value);
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//.test(value);
}

/** Whether `value` is a well-formed SRI value the browser will accept. */
export function isSriHash(value: unknown): value is string {
  return typeof value === "string" && /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/.test(value);
}

/**
 * A runtime-config body, read as the loader trusts it: null unless it names
 * one exact release. Assets only as a pair of absolute URLs, integrity only as
 * a pair of SRI hashes.
 */
export function parseRuntimeConfig(body: unknown): RuntimeConfig | null {
  if (!body || typeof body !== "object") return null;
  const answer = body as Partial<RuntimeConfig>;
  if (!isExactVersion(answer.pontkit_version)) return null;

  const config: RuntimeConfig = {
    pontkit_version: answer.pontkit_version,
    source: typeof answer.source === "string" ? answer.source : undefined,
    catalog_revision:
      typeof answer.catalog_revision === "number" ? answer.catalog_revision : undefined,
  };

  // Assets are taken only as a pair of absolute URLs; anything else means
  // "load from the CDN list by version".
  if (answer.assets && isHttpUrl(answer.assets.js) && isHttpUrl(answer.assets.css)) {
    config.assets = { js: answer.assets.js, css: answer.assets.css };
  }

  // Half a pair is no pair: the browser would check one file and not the
  // other, and nobody would notice the unchecked one.
  if (answer.integrity && isSriHash(answer.integrity.js) && isSriHash(answer.integrity.css)) {
    config.integrity = { js: answer.integrity.js, css: answer.integrity.css };
  }

  return config;
}

/**
 * Reads the platform's runtime config, or null when no candidate URL answers
 * with one that can be trusted. Never throws: the caller's fallback is the
 * stamped release, and a reachability problem should not become a page error.
 */
export async function fetchRuntimeConfig(
  options: FetchRuntimeConfigOptions = {},
): Promise<RuntimeConfig | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;

  const urls = options.urls ?? runtimeConfigUrls(options.domain);
  const timeoutMs = options.timeoutMs ?? RUNTIME_CONFIG_TIMEOUT_MS;

  for (const url of urls) {
    const config = await readOne(fetchImpl, url, timeoutMs);
    if (config) return config;
  }

  return null;
}

/**
 * The URLs to read the runtime config from, in order: the host page's own
 * (`window.__pontRuntimeConfigUrl`) alone, else the frontend API under the
 * provider's `domain` when that is a path on this origin, then the defaults.
 *
 * A confidential app's widgets reach the frontend API through its SDK route
 * (`domain` `/api/auth`), not an auth proxy, so without this the defaults miss
 * and the stamped release loads instead of the one the platform names.
 */
export function runtimeConfigUrls(domain?: string): readonly string[] {
  if (typeof window !== "undefined" && typeof window.__pontRuntimeConfigUrl === "string") {
    return [window.__pontRuntimeConfigUrl];
  }

  const base = pathOnThisOrigin(domain);
  if (!base) return RUNTIME_CONFIG_PATHS;

  return [...new Set([`${base}/v1/frontend/runtime-config`, ...RUNTIME_CONFIG_PATHS])];
}

/** `domain` without its trailing slashes when it is a path ("/api/auth"); undefined for a hostname or URL. */
function pathOnThisOrigin(domain: string | undefined): string | undefined {
  if (!domain || !domain.startsWith("/") || domain.startsWith("//") || domain.startsWith("/\\")) {
    return undefined;
  }

  return domain.replace(/\/+$/, "") || undefined;
}

async function readOne(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<RuntimeConfig | null> {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal: controller?.signal,
    });
    if (!response.ok) return null;

    return parseRuntimeConfig(await response.json());
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
