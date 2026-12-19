import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { pontkitCoreVersion } from "../loader/scripts/pontkit-core-version.mjs";

export default defineConfig({
  // CI tests before it builds: the workspace's own packages resolve to their
  // source, and the loader's constant its build would inject is defined here.
  define: { __PONTKIT_CORE_VERSION__: JSON.stringify(pontkitCoreVersion()) },
  resolve: {
    alias: [
      { find: "@pontive/react", replacement: resolve(__dirname, "../react/src/index.ts") },
      { find: "@pontive/server", replacement: resolve(__dirname, "../server/src/index.ts") },
      { find: "@pontive/pontkit-loader/proxy", replacement: resolve(__dirname, "../loader/src/proxy/index.ts") },
      { find: "@pontive/pontkit-loader", replacement: resolve(__dirname, "../loader/src/index.ts") },
    ],
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
