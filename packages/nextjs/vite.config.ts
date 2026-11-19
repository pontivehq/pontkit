import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      // Two entries. The proxy is server-only — it reads cookies and forwards
      // to the auth host — so it gets its own subpath rather than riding along
      // in the client entry where a bundler could pull it into the browser.
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        pont2: resolve(__dirname, "src/pont2.ts"),
        server: resolve(__dirname, "src/server/index.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^react/, /^next/, /^@pontive\//, "node:crypto", "node:http", "node:https"],
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts", "src/**/*.tsx"], exclude: ["**/*.test.*"] })],
});
