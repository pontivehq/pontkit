import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requestCall } from "../resource-server-express";
import {
  callDigest,
  canonicalCall,
  IDEMPOTENCY_KEY_ARGUMENT,
  queryArguments,
  routeCall,
  routeTemplate,
  toolTransactionId,
} from "./call";
import { TransactionIdRequiredError } from "./errors";

/**
 * pontive-spec 56 §5.1 and 58 §12 finding 1's shared call digest vectors:
 * the file pontive-python, pontive-go and Pontive Tollgate copy byte for byte.
 */
interface CallDigestVector {
  name: string;
  route?: { method: string; template: string; target: string };
  call: string;
  arguments: unknown;
  canonical: string;
  call_digest: string;
}

const FILE = JSON.parse(readFileSync(new URL("./testdata/call-digest-vectors.json", import.meta.url), "utf8")) as { vectors: CallDigestVector[] };

// Express is the MCP SDK's dependency, so it is installed; its types are not.
type Handler = (req: never, res: { json: (body: unknown) => void }) => void;
type Router = { get: (path: string, h: Handler) => void; post: (path: string, h: Handler) => void; all: (path: string, h: Handler) => void };
type Express = Router & { use: (path: string, router: Router) => void; listen: (port: number, host: string, ready: () => void) => { address: () => AddressInfo; close: () => void } };
const express = createRequire(import.meta.url)("express") as (() => Express) & { Router: () => Router };

describe("call digest: 56 §5.1's shared vectors", () => {
  it("has vectors, routes among them", () => {
    expect(FILE.vectors.length).toBeGreaterThan(0);
    expect(FILE.vectors.some((v) => v.route)).toBe(true);
  });

  for (const v of FILE.vectors) {
    it(v.name, async () => {
      // The vector agrees with itself.
      expect(`sha256:${createHash("sha256").update(v.canonical, "utf8").digest("hex")}`).toBe(v.call_digest);
      const call = { name: v.call, arguments: v.arguments };
      expect(canonicalCall(call)).toBe(v.canonical);
      expect(await callDigest(call)).toBe(v.call_digest);
      if (v.route) {
        // The default a route's decision digests, from the request target it receives.
        expect(routeCall(v.route.method, v.route.template, v.route.target)).toEqual(call);
        expect(routeCall(v.route.method, v.route.template, `https://api.acme.com${v.route.target}`)).toEqual(call);
        // Its template as Express writes it reads back as the template.
        expect(routeTemplate(v.route.template.replace(/\{(\w+)\}/g, ":$1")).template).toBe(v.route.template);
      }
    });
  }
});

describe("call digest: a route's call through a real Express router", () => {
  let base = "";
  let close = () => {};

  beforeAll(async () => {
    const app = express();
    const v1 = express.Router();
    const answer: Handler = (req, res) => res.json(requestCall(req));
    // Mounted at /v1, so the template is the mount path and the route path.
    for (const v of FILE.vectors) {
      if (!v.route) continue;
      const path = v.route.template.replace(/\{(\w+)\}/g, ":$1");
      if (path.startsWith("/v1/")) v1.all(path.slice(3), answer);
      else app.all(path, answer);
    }
    v1.get("/files/*path", answer);
    v1.get("/notes{/:id}", answer);
    app.use("/v1", v1);
    const server = await new Promise<ReturnType<Express["listen"]>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  for (const v of FILE.vectors.filter((v) => v.route)) {
    it(v.name, async () => {
      const res = await fetch(`${base}${v.route!.target}`, { method: v.route!.method });
      const call = await res.json();
      expect(call).toEqual({ name: v.call, arguments: v.arguments });
      expect(await callDigest(call)).toBe(v.call_digest);
    });
  }

  it("names a wildcard by its name, its segments joined by /, and keeps an optional group's parameter", async () => {
    expect(await (await fetch(`${base}/v1/files/a/b%20c.txt?x=1`)).json()).toEqual({
      name: "GET /v1/files/{path}",
      arguments: { path: { path: "a/b c.txt" }, query: { x: ["1"] } },
    });
    expect(await (await fetch(`${base}/v1/notes`)).json()).toEqual({ name: "GET /v1/notes/{id}", arguments: { path: { id: "" }, query: {} } });
    expect(await (await fetch(`${base}/v1/notes/n%2F1`)).json()).toEqual({ name: "GET /v1/notes/{id}", arguments: { path: { id: "n/1" }, query: {} } });
  });
});

describe("routeTemplate", () => {
  it.each([
    ["/v1/invoices/:id/pay", "/v1/invoices/{id}/pay", ["id"]],
    ["/v1/customers/:customer/documents/:id", "/v1/customers/{customer}/documents/{id}", ["customer", "id"]],
    ["/v1/reports", "/v1/reports", []],
    // Express 4: an optional parameter, a parameter's own pattern, a repeated one, and the bare wildcard.
    ["/users/:id?", "/users/{id}", ["id"]],
    ["/orders/:id(\\d+)/lines", "/orders/{id}/lines", ["id"]],
    ["/files/:path*", "/files/{path}", ["path"]],
    ["/files/*", "/files/{0}", ["0"]],
    // Express 5: a named wildcard, an optional group, a quoted name and an escaped character.
    ["/files/*path", "/files/{path}", ["path"]],
    ["/notes{/:id}", "/notes/{id}", ["id"]],
    ['/x/:"a-b"', "/x/{a-b}", ["a-b"]],
    ["/price\\:usd/:id", "/price:usd/{id}", ["id"]],
    // The template's own form, as Go's ServeMux writes it: kept, with {name...} written {name} and {$} dropped.
    ["/v1/jobs/{id}:cancel", "/v1/jobs/{id}:cancel", ["id"]],
    ["/files/{path...}", "/files/{path}", ["path"]],
    ["/v1/{$}", "/v1/", []],
  ])("%s is %s", (path, template, names) => {
    const route = routeTemplate(path);
    expect(route.template).toBe(template);
    expect(route.names).toEqual(names);
  });
});

describe("routeCall", () => {
  it("matches the path parameters from the target, decoded, a wildcard taking the rest", () => {
    expect(routeCall("get", "/files/{path...}", "/files/a/b%20c.txt")).toEqual({ name: "GET /files/{path}", arguments: { path: { path: "a/b c.txt" }, query: {} } });
    expect(routeCall("post", "/v1/invoices/:id/pay", "/v1/invoices/a%2Fb/pay#frag")).toEqual({
      name: "POST /v1/invoices/{id}/pay",
      arguments: { path: { id: "a/b" }, query: {} },
    });
  });

  it("takes the path parameters a router decoded, when given", () => {
    expect(routeCall("POST", "/files/*path", "/ignored?q=1", { path: ["a", "b"] })).toEqual({
      name: "POST /files/{path}",
      arguments: { path: { path: "a/b" }, query: { q: ["1"] } },
    });
  });

  it("refuses a target the route does not match, and a parameter that does not decode", () => {
    expect(() => routeCall("GET", "/v1/invoices/{id}", "/v2/invoices/1")).toThrow(TypeError);
    expect(() => routeCall("GET", "/v1/invoices/{id}", "/v1/invoices/%E0%A4%A")).toThrow("does not decode");
  });
});

describe("queryArguments", () => {
  it("decodes the query as a form, in order, a blank value kept", () => {
    expect(queryArguments("/x?b=2&a=1&b=1&c&d=&e=a+b%2Bc&f[]=1&f[]=2#h=1")).toEqual({
      b: ["2", "1"],
      a: ["1"],
      c: [""],
      d: [""],
      e: ["a b+c"],
      "f[]": ["1", "2"],
    });
    expect(queryArguments("/x")).toEqual({});
    expect(queryArguments("/x?")).toEqual({});
  });
});

describe("toolTransactionId: 56 §6.2's order", () => {
  it("is the map's, then the idempotency_key argument, then the session and request id", () => {
    expect(IDEMPOTENCY_KEY_ARGUMENT).toBe("idempotency_key");
    expect(toolTransactionId("mapped", { idempotency_key: "k" }, "s", 1)).toBe("mapped");
    expect(toolTransactionId("", { idempotency_key: "k" }, "s", 1)).toBe("k");
    expect(toolTransactionId(undefined, { idempotency_key: "k" }, "s", 1)).toBe("k");
    expect(toolTransactionId(undefined, { idempotency_key: "" }, "s", 1)).toBe("s:1");
    expect(toolTransactionId(undefined, { idempotency_key: 42 }, "s", "r")).toBe("s:r");
    expect(toolTransactionId(undefined, Object.create({ idempotency_key: "inherited" }), "s", 0)).toBe("s:0");
    expect(() => toolTransactionId(undefined, { idempotency_key: null }, undefined, 1)).toThrow(TransactionIdRequiredError);
    expect(() => toolTransactionId(undefined, undefined, "", 1)).toThrow(TransactionIdRequiredError);
  });
});

describe("callDigest", () => {
  it("needs a name, and digests null and absent arguments as {}", async () => {
    await expect(callDigest({ name: "" })).rejects.toThrow("call.name is required");
    expect(await callDigest({ name: "t" })).toBe(await callDigest({ name: "t", arguments: {} }));
    expect(await callDigest({ name: "t", arguments: null })).toBe(await callDigest({ name: "t", arguments: {} }));
    await expect(callDigest({ name: "t", arguments: { n: Number.NaN } })).rejects.toThrow(TypeError);
  });
});
