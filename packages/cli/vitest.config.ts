import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  define: {
    __PONTIVE_CLI_VERSION__: JSON.stringify("0.0.0-test"),
  },
  resolve: {
    // The workspace packages from source, so the suite runs before anything is
    // built, as CI runs it.
    alias: [
      { find: "@pontive/server/keyless", replacement: resolve(__dirname, "../server/src/keyless.ts") },
      { find: "@pontive/server/management", replacement: resolve(__dirname, "../server/src/management/index.ts") },
      { find: "@pontive/pontkit-loader/proxy", replacement: resolve(__dirname, "../loader/src/proxy/index.ts") },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
