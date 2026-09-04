import { defineConfig } from "vite";
import { resolve, dirname } from "path";
import dts from "vite-plugin-dts";
import { fileURLToPath } from "url";
import { coreElementsVersion } from "./scripts/core-elements-version.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export default defineConfig({
  define: {
    // The exact core-elements release the CDN loader fetches. See
    // src/core-elements-version.ts.
    __CORE_ELEMENTS_VERSION__: JSON.stringify(coreElementsVersion()),
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  plugins: [
    dts({
      // entryRoot can stay "src"
      entryRoot: "src",
      // outDir for all types
      outDir: "dist/types",
      // generate types for each file (multi-entry support)
      include: ["src/**/*.ts", "src/**/*.tsx"],
      // Test suites are not part of the public types.
      exclude: ["**/*.test.ts", "**/*.test.tsx"],
    }),
  ],
  build: {
    lib: {
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        react: resolve(__dirname, "src/frameworks/react/index.ts"),
        "web-components": resolve(
          __dirname,
          "src/frameworks/web-components/index.ts"
        ),
        // The one entry in this package that runs on a SERVER — a Vite config,
        // Next middleware, a Worker. It imports nothing from the others, which
        // is what keeps it clear of src/index.ts: importing THAT calls
        // loadWebComponents() as a side effect, which fetches from a CDN and
        // touches `document`. Never re-export this from the root.
        proxy: resolve(__dirname, "src/proxy/index.ts"),
      },
      name: "SaasbaseElements",
      fileName: (format, entryName) =>
        `${entryName}.${format === "es" ? "mjs" : "cjs"}`,
      formats: ["es", "cjs"],
    },
    rollupOptions: {
      external: ["react", "react-dom"],
      output: {
        globals: {
          react: "React",
          "react-dom": "ReactDOM",
        },
      },
    },
  },
});
