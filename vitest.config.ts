import { defineConfig } from "vite";
import { resolve } from "path";
import { coreElementsVersion } from "./scripts/core-elements-version.mjs";

// Standalone rather than extending vite.config.ts, which carries the
// declaration build and the multi-entry library config — neither of which has
// any business running on a test invocation. Vitest prefers this file when both
// are present.
export default defineConfig({
  define: {
    // Same source as the build's, so the suite runs against the release that
    // ships. See src/core-elements-version.ts.
    __CORE_ELEMENTS_VERSION__: JSON.stringify(coreElementsVersion()),
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  test: {
    // Node by default, and deliberately: ssr.test.ts asserts that `window`,
    // `document` and `HTMLElement` are genuinely absent, which is the condition
    // a server renderer provides rather than a simulation of one. The React
    // component suites opt into jsdom per file with a
    // `@vitest-environment jsdom` docblock.
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
