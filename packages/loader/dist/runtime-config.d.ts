/** The shape of GET /auth/v1/runtime-config. */
export interface RuntimeConfig {
    core_elements_version: string;
    catalog_revision?: number;
    source?: string;
    assets?: {
        js: string;
        css: string;
    };
    /**
     * Subresource-integrity hashes ("sha384-…") of the release's module and
     * stylesheet, recorded by the platform when the release was gated. When
     * present the loader passes them to the browser, which refuses bytes that
     * differ — from the platform origin or from any public CDN alike.
     */
    integrity?: {
        js: string;
        css: string;
    };
}
export declare const RUNTIME_CONFIG_PATHS: readonly ["/__auth/auth/v1/runtime-config", "/auth/v1/runtime-config"];
/** How long to wait for the platform before loading the stamped release. */
export declare const RUNTIME_CONFIG_TIMEOUT_MS = 1500;
export interface FetchRuntimeConfigOptions {
    fetchImpl?: typeof fetch;
    urls?: readonly string[];
    timeoutMs?: number;
}
/** Whether `value` names one release rather than a range or garbage. */
export declare function isExactVersion(value: unknown): value is string;
/** Whether `value` is a well-formed SRI value the browser will accept. */
export declare function isSriHash(value: unknown): value is string;
/**
 * Reads the platform's runtime config, or null when no candidate URL answers
 * with one that can be trusted. Never throws: the caller's fallback is the
 * stamped release, and a reachability problem should not become a page error.
 */
export declare function fetchRuntimeConfig(options?: FetchRuntimeConfigOptions): Promise<RuntimeConfig | null>;
