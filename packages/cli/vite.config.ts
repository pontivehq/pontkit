import { defineConfig } from "vite";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as { version: string };

// A Node program, not a library: an SSR build targets Node and leaves node:*
// built-ins and the package's dependencies as imports. One file, dist/cli.js,
// with the shebang npm's bin link needs.
export default defineConfig({
  define: {
    __PONTIVE_CLI_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    ssr: resolve(__dirname, "src/cli.ts"),
    target: "node20",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      // An SSR build bundles a linked workspace package; this one stays an
      // import, so the CLI runs the very keyless code pontkit's dev server does.
      external: [/^@pontive\/pontkit-server(\/|$)/, /^jose$/],
      output: {
        format: "es",
        entryFileNames: "cli.js",
        banner: "#!/usr/bin/env node",
      },
    },
  },
});
