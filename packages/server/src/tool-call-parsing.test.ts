import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { resetOidcCaches } from "./oidc";
import { BearerError, createResourceServer, type ResourceServer } from "./resource-server";
import { requireBearer, requireToolScopes } from "./resource-server-express";
import { authInfo } from "./resource-server-mcp";

/**
 * The HTTP gate and the MCP SDK read the same tool call (pontive-spec 58
 * §12's audit of the gate against the official SDK): a body a gate and its
 * server parse differently would let a token holding one tool's scope run
 * another. `rs.authorizeToolCalls` and `requireToolScopes` read the JSON the
 * SDK reads, by `JSON.parse`: a member named twice is its last in both, a
 * member's name is matched exactly in both, and a body with anything after
 * its JSON is refused by both. These bodies go to the official SDK's
 * Streamable HTTP transport with a token holding `files:read` alone, behind
 * the gate and nothing else, and `write_file`, which needs `files:write`,
 * must never run.
 */

const ISSUER = "https://acme.auth.us.pontive.app";
const RESOURCE = "https://mcp.acme.com/mcp";

let signingKey: { privateKey: CryptoKey; jwk: JWK };
let readToken = "";

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } };
  const now = Math.floor(Date.now() / 1000);
  readToken = await new SignJWT({ aud: RESOURCE, exp: now + 600, iat: now, sub: "user_alice", client_id: "app_1", scope: "files:read" })
    .setProtectedHeader({ alg: "RS256", kid: "k1", typ: "at+jwt" })
    .setIssuer(ISSUER)
    .sign(signingKey.privateKey);
});
beforeEach(() => resetOidcCaches());

function resourceServer(): ResourceServer {
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` });
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [signingKey.jwk] });
    return Response.json({}, { status: 418 });
  }) as typeof fetch;
  return createResourceServer({
    issuer: ISSUER,
    resource: RESOURCE,
    fetch: fetchFn,
    logger: { warn: () => {} },
    scopes: [
      { key: "files:read", description: "Read your files", origin: "tool_import", tools: [{ name: "read_file", read_only: true, destructive: false }] },
      { key: "files:write", description: "Change your files", origin: "tool_import", tools: [{ name: "write_file", read_only: false, destructive: true }] },
    ],
  });
}

/** A server with both tools and no gate of its own: the HTTP layer is all that holds write_file. */
function mcpServer(ran: string[]): McpServer {
  const server = new McpServer({ name: "acme-files", version: "1.0.0" });
  for (const name of ["read_file", "write_file"]) {
    server.registerTool(name, { description: name }, async () => {
      ran.push(name);
      return { content: [{ type: "text" as const, text: name }] };
    });
  }
  return server;
}

const call = (name: string, id = 1) => `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${name}","arguments":{}}}`;

/** Bodies a gate and a server could read differently. */
const BODIES: [string, string][] = [
  ["the tool named twice, the allowed one first", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","name":"write_file","arguments":{}}}`],
  ["the tool named twice, the allowed one last", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write_file","name":"read_file","arguments":{}}}`],
  ["params twice", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file"},"params":{"name":"write_file","arguments":{}}}`],
  ["the method twice, tools/list last", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"write_file","arguments":{}},"method":"tools/list"}`],
  ["the method twice, tools/call last", `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"name":"write_file","arguments":{}},"method":"tools/call"}`],
  ["the method in another case beside tools/list", `{"jsonrpc":"2.0","id":1,"Method":"tools/call","method":"tools/list","params":{"name":"write_file","arguments":{}}}`],
  ["the method alone in another case", `{"jsonrpc":"2.0","id":1,"METHOD":"tools/call","params":{"name":"write_file","arguments":{}}}`],
  ["the method's value in another case", `{"jsonrpc":"2.0","id":1,"method":"Tools/Call","params":{"name":"write_file","arguments":{}}}`],
  ["the name in another case beside the allowed one", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"Name":"write_file","name":"read_file","arguments":{}}}`],
  ["the name alone in another case", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"NAME":"write_file","arguments":{}}}`],
  ["the name's value in another case", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"Write_File","arguments":{}}}`],
  ["the name written with escapes", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"\\u0077rite\\u005ffile","arguments":{}}}`],
  ["the name inside __proto__", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"__proto__":{"name":"write_file"},"name":"read_file","arguments":{}}}`],
  ["the method inside __proto__", `{"__proto__":{"method":"tools/call"},"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"name":"write_file","arguments":{}}}`],
  ["a second message after the first", `${call("read_file")}${call("write_file", 2)}`],
  ["a second message after a newline", `${call("read_file")}\n${call("write_file", 2)}`],
  ["a batch with the call second", `[${call("read_file")},${call("write_file", 2)}]`],
  ["trailing data", `${call("read_file")} x`],
  ["a byte order mark first", `﻿${call("write_file")}`],
  ["the call as a notification", `{"jsonrpc":"2.0","method":"tools/call","params":{"name":"write_file","arguments":{}}}`],
];

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
});

describe("the tool-call gate reads what the MCP SDK reads", () => {
  it("lets read_file through and refuses write_file, so the bodies below test the gate", async () => {
    const rs = resourceServer();
    for (const [handle, label] of [
      [(body: string, ran: string[]) => webStandard(rs, body, ran, "parsedBody"), "parsedBody"],
      [(body: string, ran: string[]) => webStandard(rs, body, ran, "own"), "own"],
    ] as const) {
      const ran: string[] = [];
      expect((await handle(call("read_file"), ran)).status, label).toBe(200);
      expect((await handle(call("write_file"), ran)).status, label).toBe(403);
      expect(ran, label).toEqual(["read_file"]);
    }
  });

  /**
   * The Web-standard wiring the docs give: the gate checks the body, and the
   * transport is handed the same parsed body ("parsedBody"); or the gate
   * parses a copy and the transport parses the request itself ("own"), so
   * two parsers read the same bytes. A body the gate cannot parse goes to the
   * transport anyway, to show the SDK refuses it too.
   */
  async function webStandard(rs: ResourceServer, raw: string, ran: string[], mode: "parsedBody" | "own"): Promise<Response> {
    const request = new Request(RESOURCE, { method: "POST", headers: headers(readToken), body: raw });
    const caller = await rs.requireBearer()(request);
    if (caller instanceof Response) return caller;
    let body: unknown;
    let parsed = true;
    try {
      body = mode === "own" ? await request.clone().json() : await request.json();
    } catch {
      parsed = false;
    }
    if (parsed) {
      try {
        await rs.authorizeToolCalls(caller, body);
      } catch (err) {
        if (err instanceof BearerError) return err.toResponse();
        throw err;
      }
    }
    const server = mcpServer(ran);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const forTransport = mode === "own" || !parsed ? request : new Request(RESOURCE, { method: "POST", headers: headers(readToken), body: "" });
    try {
      return await transport.handleRequest(forTransport, {
        authInfo: authInfo(rs, caller),
        ...(mode === "parsedBody" && parsed ? { parsedBody: body } : {}),
      });
    } finally {
      await server.close();
    }
  }

  for (const mode of ["parsedBody", "own"] as const) {
    describe(`Web-standard, the transport ${mode === "own" ? "parsing the request itself" : "handed the parsed body"}`, () => {
      it.each(BODIES)("%s: write_file never runs", async (_name, raw) => {
        const ran: string[] = [];
        const res = await webStandard(resourceServer(), raw, ran, mode);
        expect(ran).not.toContain("write_file");
        // The gate or the SDK refused it, or the SDK ran what the gate let through.
        expect([200, 202, 400, 403]).toContain(res.status);
      });
    });
  }

  it("refuses at the gate each body the SDK reads as a call to write_file", async () => {
    const rs = resourceServer();
    const refused = ["the tool named twice, the allowed one first", "params twice", "the method twice, tools/call last", "the name written with escapes", "a batch with the call second", "a byte order mark first", "the call as a notification"];
    for (const [name, raw] of BODIES.filter(([n]) => refused.includes(n))) {
      expect((await webStandard(rs, raw, [], "parsedBody")).status, name).toBe(403);
    }
    for (const [name, raw] of BODIES.filter(([n]) => n.startsWith("a second message") || n === "trailing data")) {
      const res = await webStandard(rs, raw, [], "own");
      expect(res.status, name).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code, name).toBe(-32700);
    }
  });
});

// Express is the MCP SDK's dependency, so it is installed; its types are not.
type ExpressApp = {
  use: (...handlers: unknown[]) => void;
  post: (path: string, ...handlers: unknown[]) => void;
  listen: (port: number, host: string, ready: () => void) => { address: () => AddressInfo; close: () => void };
};
const express = createRequire(import.meta.url)("express") as (() => ExpressApp) & { json: () => unknown };

describe("the tool-call gate reads what the MCP SDK reads: Express, as the docs wire it", () => {
  let base = "";
  let close = () => {};
  const ran: string[] = [];

  beforeAll(async () => {
    const rs = resourceServer();
    const app = express();
    app.use(express.json());
    app.post("/mcp", requireBearer(rs), requireToolScopes(rs), async (req: { body: unknown }, res: unknown) => {
      const server = mcpServer(ran);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(req as never, res as never, req.body);
    });
    const listening = await new Promise<ReturnType<ExpressApp["listen"]>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${listening.address().port}`;
    close = () => listening.close();
  });
  afterAll(() => close());

  it("lets read_file through and refuses write_file", async () => {
    ran.length = 0;
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: headers(readToken), body: call("read_file") })).status).toBe(200);
    expect((await fetch(`${base}/mcp`, { method: "POST", headers: headers(readToken), body: call("write_file") })).status).toBe(403);
    expect(ran).toEqual(["read_file"]);
  });

  it.each(BODIES)("%s: write_file never runs", async (_name, raw) => {
    ran.length = 0;
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: headers(readToken), body: raw });
    await res.arrayBuffer();
    expect(ran).not.toContain("write_file");
    expect([200, 202, 400, 403]).toContain(res.status);
  });
});
