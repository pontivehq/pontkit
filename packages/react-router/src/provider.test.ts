import { describe, expect, it } from "vitest";
import { routable } from "./provider";

describe("routable", () => {
  it("is true for a path on this origin", () => {
    expect(routable("/signup?redirect_url=%2F", "/api/auth")).toBe(true);
  });

  it("is false for another origin and the SDK's own routes", () => {
    expect(routable("https://acme.auth.us.pontive.dev/login")).toBe(false);
    expect(routable("//evil.example/")).toBe(false);
    expect(routable("/api/auth/login", "/api/auth")).toBe(false);
    expect(routable("/api/auth", "/api/auth")).toBe(false);
    expect(routable("/api/authors", "/api/auth")).toBe(true);
  });
});
