import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      // Two entries: the legacy elements at the root, pont2's under /pont2
      // (pontkit-core migration tracker E-3c). At S7 the subpath becomes the root.
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        pont2: resolve(__dirname, "src/pont2/index.ts"),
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
