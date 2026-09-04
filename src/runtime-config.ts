// Which @saasbase-io/core-elements release to load, asked of the platform.
//
// The platform decides which release a project's screens render with — one
// deployment default, an optional per-project canary — and publishes the answer
// at `GET /auth/v1/runtime-config` on the project's auth server
// (saasbase-spec/21-element-versioning-and-compatibility.md §9). This package
// reads it once, before importing the bundle, so an embedded widget renders
// with the same release the hosted login pages do. The build-time stamp
// (CORE_ELEMENTS_VERSION) is the fallback when the answer cannot be read.
//
// The endpoint is reached through the app's own origin when the SDK's proxy is
// mounted (`/__auth/auth/v1/...`), and directly on `/auth/v1/...` when the app
// itself runs on the auth domain. Both are tried; a host page can name a URL
// outright with `window.__saasbaseRuntimeConfigUrl`.

/** The shape of GET /auth/v1/runtime-config. */
export interface RuntimeConfig {
  core_elements_version: string;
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

export const RUNTIME_CONFIG_PATHS = [
  "/__auth/auth/v1/runtime-config",
  "/auth/v1/runtime-config",
] as const;

/** How long to wait for the platform before loading the stamped release. */
export const RUNTIME_CONFIG_TIMEOUT_MS = 1500;

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export interface FetchRuntimeConfigOptions {
  fetchImpl?: typeof fetch;
  urls?: readonly string[];
  timeoutMs?: number;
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
 * Reads the platform's runtime config, or null when no candidate URL answers
 * with one that can be trusted. Never throws: the caller's fallback is the
 * stamped release, and a reachability problem should not become a page error.
 */
export async function fetchRuntimeConfig(
  options: FetchRuntimeConfigOptions = {},
): Promise<RuntimeConfig | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;

  const urls = options.urls ?? candidateUrls();
  const timeoutMs = options.timeoutMs ?? RUNTIME_CONFIG_TIMEOUT_MS;

  for (const url of urls) {
    const config = await readOne(fetchImpl, url, timeoutMs);
    if (config) return config;
  }

  return null;
}

function candidateUrls(): readonly string[] {
  if (typeof window !== "undefined" && typeof window.__saasbaseRuntimeConfigUrl === "string") {
    return [window.__saasbaseRuntimeConfigUrl];
  }

  return RUNTIME_CONFIG_PATHS;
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

    const body = (await response.json()) as Partial<RuntimeConfig> | null;
    if (!body || !isExactVersion(body.core_elements_version)) return null;

    const config: RuntimeConfig = {
      core_elements_version: body.core_elements_version,
      source: typeof body.source === "string" ? body.source : undefined,
      catalog_revision:
        typeof body.catalog_revision === "number" ? body.catalog_revision : undefined,
    };

    // Assets are taken only as a pair of absolute URLs; anything else means
    // "load from the CDN list by version".
    if (body.assets && isHttpUrl(body.assets.js) && isHttpUrl(body.assets.css)) {
      config.assets = { js: body.assets.js, css: body.assets.css };
    }

    // Half a pair is no pair: the browser would check one file and not the
    // other, and nobody would notice the unchecked one.
    if (body.integrity && isSriHash(body.integrity.js) && isSriHash(body.integrity.css)) {
      config.integrity = { js: body.integrity.js, css: body.integrity.css };
    }

    return config;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
