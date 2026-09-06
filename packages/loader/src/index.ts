/**
 * The CDN loader.
 *
 * Every framework binding sits on this: it resolves which @pontive/pontkit-core
 * release to load, fetches it with its integrity hashes, and puts the SDK on
 * the window where the elements and the bindings can both find it.
 *
 * Kept separate from the bindings because Vue, Svelte and Solid need almost
 * nothing else, and must not pull in React to get it.
 */
export { loadWebComponents } from "./load-web-components";
export { ensureCoreSdkLoaded } from "./sdk-loaded";
export {
  fetchRuntimeConfig,
  isExactVersion,
  isSriHash,
  RUNTIME_CONFIG_PATHS,
  RUNTIME_CONFIG_TIMEOUT_MS,
} from "./runtime-config";
export { CORE_ELEMENTS_VERSION } from "./core-elements-version";
