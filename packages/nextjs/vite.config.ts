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
        server: resolve(__dirname, "src/server/index.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^react/, /^next/, /^@pontive\//, "node:crypto", "node:http", "node:https"],
      // The client entry is a client boundary: its components render from a
      // Server Component as client components, and `pontive.Provider`
      // (./server) renders its half from there. A banner, since Rollup drops
      // a module-level "use client" from the source. The server entry imports
      // the client one by its package name, so no chunk is shared between
      // them for the directive to leak into.
      output: { banner: (chunk) => (chunk.name === "index" ? '"use client";' : "") },
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts", "src/**/*.tsx"], exclude: ["**/*.test.*"] })],
});
