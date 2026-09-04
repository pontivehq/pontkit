export {};

declare global {
  interface Window {
    /** Set once a copy of this package has put the SDK on the window. */
    __saasbaseElementsLoaded?: boolean;
    /** The load in flight, shared across copies of this package on one page. */
    __saasbaseElementsLoading?: Promise<any>;
    __saasbaseCoreSdk?: any;
    /**
     * Where to read the platform's runtime config from, when the defaults
     * (`/__auth/auth/v1/runtime-config`, then `/auth/v1/runtime-config`) do not
     * reach the project's auth server from this page.
     */
    __saasbaseRuntimeConfigUrl?: string;
  }

  /**
   * The exact @saasbase-io/core-elements release this package was built and
   * tested against. Injected by the build (vite.config.ts `define`) and by the
   * test runner (vitest.config.ts) from the installed dev dependency, so the
   * value that ships is the one the suite ran with. Read it through
   * src/core-elements-version.ts, never directly.
   */
  const __CORE_ELEMENTS_VERSION__: string;
}
