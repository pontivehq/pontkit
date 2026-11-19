import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { coreElementsVersion } from "../loader/scripts/core-elements-version.mjs";

export default defineConfig({
  // The workspace link resolves @pontive/pontkit-loader to its source, so this
  // package's tests compile the loader too — including the constant its build
  // normally injects.
  define: { __CORE_ELEMENTS_VERSION__: JSON.stringify(coreElementsVersion()) },
  resolve: {
    // Spelled out because resolving the link to a source entry loses the
    // exports map: a bare "@pontive/pontkit-loader/proxy" then resolves to
    // "…/loader/src/index.ts/proxy", which is not a path.
    alias: [
      {
        find: "@pontive/pontkit-server",
        replacement: resolve(__dirname, "../server/src/index.ts"),
      },
      {
        find: "@pontive/pontkit-react/pont2",
        replacement: resolve(__dirname, "../react/src/pont2/index.ts"),
      },
      {
        find: "@pontive/pontkit-loader/proxy",
        replacement: resolve(__dirname, "../loader/src/proxy/index.ts"),
      },
      {
        find: "@pontive/pontkit-loader",
        replacement: resolve(__dirname, "../loader/src/index.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
