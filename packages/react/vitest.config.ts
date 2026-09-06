import { defineConfig } from "vitest/config";
import { coreElementsVersion } from "../loader/scripts/core-elements-version.mjs";

export default defineConfig({
  // The workspace link resolves @pontive/pontkit-loader to its source, so this
  // package's tests compile the loader too — including the constant its build
  // normally injects.
  define: { __CORE_ELEMENTS_VERSION__: JSON.stringify(coreElementsVersion()) },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
