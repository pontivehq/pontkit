import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { pontkitCoreVersion } from "../loader/scripts/pontkit-core-version.mjs";

export default defineConfig({
  // The workspace link resolves @pontive/pontkit-loader to its source, so this
  // package's tests compile the loader too — including the constant its build
  // normally injects.
  define: { __PONTKIT_CORE_VERSION__: JSON.stringify(pontkitCoreVersion()) },
  resolve: {
    // Spelled out because resolving the link to a source entry loses the
    // exports map: a bare "@pontive/pontkit-loader/proxy" then resolves to
    // "…/loader/src/index.ts/proxy", which is not a path.
    alias: [
      // The server entry imports the client one by its package name (see
      // vite.config.ts); here it is the source.
      {
        find: /^@pontive\/nextjs$/,
        replacement: resolve(__dirname, "src/index.ts"),
      },
      {
        find: "@pontive/server",
        replacement: resolve(__dirname, "../server/src/index.ts"),
      },
      {
        find: "@pontive/react",
        replacement: resolve(__dirname, "../react/src/index.ts"),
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
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
