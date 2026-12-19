import { beforeEach, describe, expect, it, vi } from "vitest";

const context = vi.hoisted(() => ({ value: undefined as Record<string, unknown> | undefined }));

vi.mock("@tanstack/react-start", () => ({
  getGlobalStartContext: () => context.value,
  createMiddleware: () => ({ server: (fn: unknown) => ({ options: { server: fn } }) }),
}));

const { getSession, requireSession, sessionMiddleware } = await import("./session");

const SESSION = { user: { sub: "user_1" }, accessToken: "at" };

beforeEach(() => {
  context.value = undefined;
});

describe("getSession", () => {
  it("is the session pontiveMiddleware() left on the request", () => {
    context.value = { pontive: { session: SESSION } };
    expect(getSession()).toBe(SESSION);
  });

  it("is null for a signed-out request", () => {
    context.value = { pontive: { session: null } };
    expect(getSession()).toBeNull();
  });

  it("says how to add the middleware when it has not run", () => {
    expect(() => getSession()).toThrow(/requestMiddleware: \[pontiveMiddleware\(\)\]/);
  });
});

describe("requireSession and sessionMiddleware", () => {
  it("refuse a signed-out request with a 401", () => {
    context.value = { pontive: { session: null } };
    expect(() => requireSession()).toThrow(expect.objectContaining({ status: 401, message: "No one is signed in." }));
  });

  it("give a server function the session as context.session", async () => {
    context.value = { pontive: { session: SESSION } };
    const server = (sessionMiddleware as unknown as { options: { server: (a: { next: (o: unknown) => unknown }) => unknown } }).options.server;
    const next = vi.fn((options: unknown) => options);
    expect(await server({ next })).toEqual({ context: { session: SESSION } });
  });
});
