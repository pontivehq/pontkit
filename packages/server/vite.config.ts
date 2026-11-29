import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";

export default defineConfig({
  build: {
    lib: {
      // Server-only: no browser entry at all, so no bundler can pull session
      // sealing or the client secret into a page.
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        "resource-server": resolve(__dirname, "src/resource-server.ts"),
        authorization: resolve(__dirname, "src/authorization.ts"),
        "resource-server-express": resolve(__dirname, "src/resource-server-express.ts"),
        // The only entry that imports the MCP SDK, an optional peer dependency.
        "resource-server-mcp": resolve(__dirname, "src/resource-server-mcp.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^jose/, /^@modelcontextprotocol\//],
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*"] })],
});
