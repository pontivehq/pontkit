import { defineConfig } from "vite";
import { resolve } from "path";

// Standalone rather than extending vite.config.ts, which carries the
// declaration build and the multi-entry library config — neither of which has
// any business running on a test invocation. Vitest prefers this file when both
// are present.
export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  test: {
    // The proxy suite builds its own Requests and stubs its own fetch, so the
    // Web APIs it needs are the ones Node already has. No jsdom in the tree.
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
