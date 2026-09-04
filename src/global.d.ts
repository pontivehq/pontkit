export {};

declare global {
  interface Window {
    /** Set once a copy of this package has put the SDK on the window. */
    __saasbaseElementsLoaded?: boolean;
    /** The load in flight, shared across copies of this package on one page. */
    __saasbaseElementsLoading?: Promise<any>;
    __saasbaseCoreSdk?: any;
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
