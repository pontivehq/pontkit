import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { coreElementsVersion } from "../loader/scripts/core-elements-version.mjs";

export default defineConfig({
  // The workspace link points at packages/loader, but that package.json
  // resolves to dist/ — which does not exist on a fresh checkout, and CI runs
  // the suites from source ahead of the build. Alias the specifier to the
  // loader's entry source so these tests compile it rather than a build
  // artifact, and so a broken loader fails here instead of after a build.
  resolve: {
    alias: {
      "@pontive/pontkit-loader": resolve(__dirname, "../loader/src/index.ts"),
    },
  },
  // The loader is compiled from source here, so it needs the constant its own
  // build normally injects.
  define: { __CORE_ELEMENTS_VERSION__: JSON.stringify(coreElementsVersion()) },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
