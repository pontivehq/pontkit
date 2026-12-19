import { defineConfig } from "vite";
import { resolve } from "node:path";
import dts from "vite-plugin-dts";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  // Sent as client.version when keyless mode provisions an instance.
  define: { __PONTIVE_SERVER_VERSION__: JSON.stringify(pkg.version) },
  build: {
    lib: {
      // Server-only: no browser entry at all, so no bundler can pull session
      // sealing or the client secret into a page.
      entry: {
        index: resolve(__dirname, "src/index.ts"),
        "resource-server": resolve(__dirname, "src/resource-server.ts"),
        authorization: resolve(__dirname, "src/authorization.ts"),
        // The management API client, generated from its OpenAPI documents.
        management: resolve(__dirname, "src/management/index.ts"),
        // Keyless mode's provisioning client and files, for the pontive CLI.
        keyless: resolve(__dirname, "src/keyless.ts"),
        "resource-server-express": resolve(__dirname, "src/resource-server-express.ts"),
        // Express 5 middleware for both jobs: sign-in and sessions, and the resource server's.
        express: resolve(__dirname, "src/express.ts"),
        // The metered LLM client's errors, presets and types; it imports no provider SDK.
        ai: resolve(__dirname, "src/ai.ts"),
        // The only entry that imports the MCP SDK, an optional peer dependency.
        "resource-server-mcp": resolve(__dirname, "src/resource-server-mcp.ts"),
        // Resource filters for the ORMs (pontive-spec 60 D13), one entry each:
        // Prisma's imports nothing, TypeORM's its types only, Drizzle's
        // drizzle-orm, an optional peer dependency.
        prisma: resolve(__dirname, "src/prisma.ts"),
        drizzle: resolve(__dirname, "src/drizzle.ts"),
        typeorm: resolve(__dirname, "src/typeorm.ts"),
      },
      formats: ["es", "cjs"],
      fileName: (format, name) => `${name}.${format === "es" ? "js" : "cjs"}`,
    },
    rollupOptions: {
      external: [/^jose/, /^@modelcontextprotocol\//, /^drizzle-orm(\/|$)/, /^typeorm(\/|$)/],
    },
    sourcemap: true,
  },
  plugins: [dts({ rollupTypes: false, include: ["src/**/*.ts"], exclude: ["**/*.test.*", "**/testdata/**"] })],
});
