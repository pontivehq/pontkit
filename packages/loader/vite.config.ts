import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";
import { pontkitCoreVersion } from "./scripts/pontkit-core-version.mjs";

export default defineConfig({
  define: {
    // The exact @pontive/pontkit-core release this build loads from the CDN,
    // read from the installed dev dependency. Without this the constant reaches
    // the shipped bundle as a bare identifier and throws ReferenceError on
    // import — which is what happened when the per-package configs were split
    // out of the old root one and this was left behind.
    __PONTKIT_CORE_VERSION__: JSON.stringify(pontkitCoreVersion()),
  },
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        // The auth proxy, as its own subpath: a Vite config imports it at
        // build time and should not pull the CDN loader in with it.
        proxy: resolve(__dirname, "src/proxy/index.ts"),
        // The Vite plugin, for vite.config.ts: imports the app's own Vite
        // when the config is read, never the loader.
        vite: resolve(__dirname, "src/vite.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^react/, /^next/, /^@pontive\//, /^vite$/, "node:crypto", "node:http", "node:https"],
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts", "src/**/*.tsx"], exclude: ["**/*.test.*"] })],
});
