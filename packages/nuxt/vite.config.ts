import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

const src = (path: string) => resolve(__dirname, "src", path);

export default defineConfig({
  build: {
    // Node only: the module runs in Nuxt's build, and the runtime files are
    // handed to Nuxt, which builds them into the app with its own aliases
    // (`nuxt/app`, `nuxt/server`) and `import.meta.server`, left as written.
    ssr: true,
    lib: {
      entry: {
        module: src("module.ts"),
        server: src("server.ts"),
        "runtime/plugin": src("runtime/plugin.ts"),
        "runtime/middleware/auth": src("runtime/middleware/auth.ts"),
        "runtime/server/middleware": src("runtime/server/middleware.ts"),
      },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: {
      external: [/^nuxt(\/|$)/, /^@nuxt\//, /^#/, /^vue(\/|$)/, /^@pontive\//, /^node:/],
    },
    sourcemap: true,
    minify: false,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*"] })],
});
