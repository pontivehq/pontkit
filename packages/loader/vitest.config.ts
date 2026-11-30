import { defineConfig } from "vitest/config";
import { pontkitCoreVersion } from "./scripts/pontkit-core-version.mjs";

export default defineConfig({
  // The same value the build injects, read from the installed dev dependency
  // rather than written out here — the suite asserts that this matches both
  // package.json's pin and the peer range, so a literal would make it assert
  // against itself.
  define: { __PONTKIT_CORE_VERSION__: JSON.stringify(pontkitCoreVersion()) },
  test: {
    // node, not jsdom: these suites assert what happens on a SERVER, where
    // window and HTMLElement genuinely do not exist.
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
