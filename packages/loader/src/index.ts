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
export { loadWebComponents } from "./load-web-components";
export {
  fetchRuntimeConfig,
  isExactVersion,
  isSriHash,
  RUNTIME_CONFIG_PATHS,
  RUNTIME_CONFIG_TIMEOUT_MS,
} from "./runtime-config";
export { CORE_ELEMENTS_VERSION } from "./core-elements-version";
