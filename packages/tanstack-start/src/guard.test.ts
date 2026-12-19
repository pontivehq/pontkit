import { describe, expect, it } from "vitest";
import { isRedirect } from "@tanstack/react-router";
import { requireAuth } from "./guard";

const location = { href: "/orders?page=2" };

function thrown(fn: () => void): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("requireAuth", () => {
  it("lets a signed-in visitor through", () => {
    const guard = requireAuth();
    expect(guard({ context: { pontive: { domain: "/api/auth", session: { user: { sub: "u" }, organization: null } } }, location })).toBeUndefined();
  });

  it("sends a signed-out visitor to the SDK's sign-in route, as a page load, and back after", () => {
    const error = thrown(() => requireAuth()({ context: { pontive: { domain: "/api/auth", session: null } }, location }));
    expect(isRedirect(error)).toBe(true);
    const options = (error as { options: { href: string; reloadDocument: boolean } }).options;
    expect(options.href).toBe("/api/auth/login?returnTo=%2Forders%3Fpage%3D2");
    expect(options.reloadDocument).toBe(true);
  });

  it("says what the root route needs when it has not loaded the session", () => {
    expect(() => requireAuth()({ context: {}, location })).toThrow(/getPontive\(\)/);
  });
});
