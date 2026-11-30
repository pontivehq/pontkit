import { describe, it, expect } from "vitest";
import { viteAuthProxy } from "./vite";

// The Vite dev-server adapter.
//
// It emits configuration rather than handling requests, so what it has to get
// right is agreement: the same prefixes the request handler carries, rewritten
// the same way. The handler and the Next.js rewrites live in
// @pontive/pontkit-nextjs and are tested beside themselves; these assertions are
// what notice when the two drift apart.

const AUTH_HOST = "auth.example.test";

describe("the vite dev-server config", () => {
  it("vite proxies the same prefixes, and changes the origin", () => {
    const proxy = viteAuthProxy({ authHost: AUTH_HOST });

    expect(Object.keys(proxy)).toEqual(["/__pontive/v1/frontend", "/__pontive/v1/me", "/__pontive/oauth2"]);

    for (const entry of Object.values(proxy)) {
      expect(entry.target).toBe(`https://${AUTH_HOST}`);
      expect(entry.changeOrigin).toBe(true);
      expect(entry.rewrite("/__pontive/oauth2/token")).toBe("/oauth2/token");
    }
  });

  it("vite mounted at the root rewrites nothing", () => {
    const proxy = viteAuthProxy({ authHost: AUTH_HOST, basePath: "/" });

    expect(Object.keys(proxy)).toEqual(["/v1/frontend", "/v1/me", "/oauth2"]);
    expect(Object.values(proxy)[0].rewrite("/oauth2/token")).toBe("/oauth2/token");
  });

});
