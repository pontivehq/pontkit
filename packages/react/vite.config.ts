import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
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
