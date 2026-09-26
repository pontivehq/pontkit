import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      // Server-only: no browser entry at all, so no bundler can pull session
      // sealing or the client secret into a page.
      entry: { index: resolve(__dirname, "src/index.ts") },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^jose/],
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*"] })],
});
