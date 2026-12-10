export {};

declare global {
  interface Window {
    /** Set once a copy of this package has loaded the core module. */
    __pontLoaded?: boolean;
    /** The load in flight, shared across copies of this package on one page. */
    __pontLoading?: Promise<any>;
    /** The loaded @pontive/pontkit-core module. */
    __pontCore?: any;
    /**
     * Where to read the platform's runtime config from, when the defaults
     * (under the provider's `domain` when it is a path on this origin, then
     * `/__pontive/v1/frontend/runtime-config`, then `/v1/frontend/runtime-config`)
     * do not reach the project's auth server from this page.
     */
    __pontRuntimeConfigUrl?: string;
  }

  /**
   * The exact @pontive/pontkit-core release this package was built and
   * tested against. Injected by the build (vite.config.ts `define`) and by the
   * test runner (vitest.config.ts) from the installed dev dependency, so the
   * value that ships is the one the suite ran with. Read it through
   * src/pontkit-core-version.ts, never directly.
   */
  const __PONTKIT_CORE_VERSION__: string;
}
