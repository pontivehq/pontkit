/**
 * The CDN loader.
 *
 * Every framework binding sits on this: it resolves which @pontive/pontkit-core
 * release to load and fetches its module and stylesheet with their integrity
 * hashes. The elements define themselves when the module runs.
 *
 * Kept separate from the bindings because Vue, Svelte and Solid need almost
 * nothing else, and must not pull in React to get it.
 */
export { kitPreloads, loadWebComponents } from "./load-web-components";
export type { KitPreloads, LoadWebComponentsOptions } from "./load-web-components";
export {
  fetchRuntimeConfig,
  isExactVersion,
  isSriHash,
  parseRuntimeConfig,
  runtimeConfigUrls,
  RUNTIME_CONFIG_PATHS,
  RUNTIME_CONFIG_TIMEOUT_MS,
} from "./runtime-config";
export type { PageRuntimeConfig, RuntimeConfig } from "./runtime-config";
export { PONTKIT_CORE_VERSION } from "./pontkit-core-version";
