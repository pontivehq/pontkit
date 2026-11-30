/**
 * The exact `@pontive/pontkit-core` release this build loads from the CDN.
 *
 * It is the version installed as a dev dependency when the package was built —
 * i.e. the one the test suite ran against — baked in by `define` in
 * vite.config.ts and vitest.config.ts (see scripts/pontkit-core-version.mjs).
 * An exact version, never a range: an exact release is immutable on the CDN,
 * cacheable forever, and the only form that admits an integrity hash.
 *
 * Nothing at runtime may replace this with "whatever is newest" — that is the
 * defect it exists to end. The platform's runtime-config endpoint will be
 * allowed to override it, because that answer is the one the platform has
 * gated (pontive-spec/21-element-versioning-and-compatibility.md §9).
 */
export const PONTKIT_CORE_VERSION: string = __PONTKIT_CORE_VERSION__;
