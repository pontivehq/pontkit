import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

const src = (path: string) => resolve(__dirname, "src", path);

export default defineConfig({
  build: {
    // ES modules, left as written for TanStack Start's own compiler: the app's
    // build runs it over this package (it names @tanstack/react-start as a
    // peer), so `createServerFn` and `createMiddleware(...).server()` keep
    // their server halves out of the browser's bundle, the request
    // middleware's body included, behind its dynamic import.
    lib: {
      entry: { index: src("index.ts"), server: src("server/index.ts") },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: {
      external: [/^@tanstack\//, /^react(\/|$)/, /^react-dom(\/|$)/, /^@pontive\//, /^node:/],
    },
    sourcemap: true,
    minify: false,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*"] })],
});
