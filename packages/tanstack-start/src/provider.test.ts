import { describe, expect, it } from "vitest";
import { routable } from "./provider";

const router = {
  getMatchedRoutes: (pathname: string) =>
    [[], {}, ["/", "/login", "/signup"].includes(pathname) ? { id: pathname } : undefined] as const,
};

describe("routable", () => {
  it("is true for a path the router has a route for", () => {
    expect(routable(router, "/signup?redirect_url=%2F", "/api/auth")).toBe(true);
  });

  it("is false for a path it has none for, another origin, and the SDK's own routes", () => {
    expect(routable(router, "/elsewhere")).toBe(false);
    expect(routable(router, "https://acme.auth.us.pontive.dev/login")).toBe(false);
    expect(routable(router, "//evil.example/")).toBe(false);
    expect(routable({ getMatchedRoutes: () => [[], {}, { id: "$" }] as const }, "/api/auth/login", "/api/auth")).toBe(false);
  });
});
