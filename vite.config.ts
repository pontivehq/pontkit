import { defineConfig } from "vite";
import { resolve, dirname } from "path";
import dts from "vite-plugin-dts";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export default defineConfig({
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
