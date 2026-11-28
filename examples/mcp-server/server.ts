// A minimal MCP server protected by Pontive, for an end-to-end test of the
// resource-server middleware (pontive-spec 44 §11): an MCP client connects,
// gets a 401 naming this server's protected resource metadata, signs the user
// in at the Pontive instance, and calls the tools with the token it got.
//
//   PONTIVE_ISSUER=https://<instance>.auth.us.pontive-dev.com npm start
//
// See README.md for the dashboard setup.
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createResourceServer } from "@pontive/pontkit-server/resource-server";
import { requireBearer, wellKnown } from "@pontive/pontkit-server/resource-server/express";
import { principalOf } from "@pontive/pontkit-server/resource-server/mcp";

const port = Number(process.env.PORT ?? 3333);
const issuer = process.env.PONTIVE_ISSUER;
if (!issuer) {
  console.error("PONTIVE_ISSUER is required: the instance's auth domain, e.g. https://acme.auth.us.pontive-dev.com");
  process.exit(1);
}

// The API's identifier, exactly as registered in the dashboard (Products → APIs).
const resource = process.env.MCP_RESOURCE ?? `http://localhost:${port}/mcp`;

const rs = createResourceServer({
  issuer: issuer.split(",").map((s) => s.trim()),
  resource,
  scopes: ["demo:read"],
  resourceName: "Pontive test MCP server",
  // Older MCP clients ask the resource server for the authorization server's
  // metadata; proxy it so they still find Pontive.
  authorizationServerMetadataProxy: true,
});

const app = express();
app.use(express.json());
app.use(wellKnown(rs));

app.post("/mcp", requireBearer(rs, { scopes: ["demo:read"] }), async (req, res) => {
  const server = new McpServer({ name: "pontive-test", version: "1.0.0" });

  server.registerTool(
    "whoami",
    { description: "Who the token says is calling: the verified Pontive principal." },
    async (extra) => {
      const p = principalOf(extra.authInfo);
      const { token: _token, ...shown } = p ?? ({} as Record<string, unknown>);
      return { content: [{ type: "text", text: JSON.stringify(shown, null, 2) }] };
    },
  );

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => void transport.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// Stateless server: no SSE stream or session to resume.
app.all("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").json({ error: "method_not_allowed" });
});

app.listen(port, () => {
  console.log(`MCP server on http://localhost:${port}/mcp`);
  console.log(`resource ${resource}; issuers ${rs.issuers.join(", ")}`);
  console.log(`metadata ${rs.metadataUrl}`);
});
