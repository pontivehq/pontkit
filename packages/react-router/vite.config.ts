import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

const src = (path: string) => resolve(__dirname, "src", path);

export default defineConfig({
  build: {
    // ES modules. The server half is imported only by a route module's
    // server exports (middleware, loader, action), which React Router's build
    // leaves out of the browser's bundle, and this package with them.
    lib: {
      entry: { index: src("index.ts"), server: src("server/index.ts") },
      formats: ["es"],
      fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: {
      external: [/^react-router(\/|$)/, /^react(\/|$)/, /^react-dom(\/|$)/, /^@pontive\//, /^node:/],
    },
    sourcemap: true,
    minify: false,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*"] })],
});
