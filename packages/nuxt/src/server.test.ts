import type { Session } from "@pontive/server";
import { describe, expect, it } from "vitest";
import { CONTEXT_KEY } from "./context";
import { getSession, requireSession } from "./server";

const SESSION = { user: { id: "user_1", emailVerified: true } } as Session;
const event = (session: Session | null) => ({ context: { [CONTEXT_KEY]: { session, providerProps: async () => ({}) } } });

describe("getSession and requireSession", () => {
  it("read the session the module's middleware left on the request", () => {
    expect(getSession(event(SESSION))).toBe(SESSION);
    expect(getSession(event(null))).toBeNull();
    expect(requireSession(event(SESSION))).toBe(SESSION);
  });

  it("refuse with a 401 when no one is signed in", () => {
    let error: unknown;
    try {
      requireSession(event(null));
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({ statusCode: 401, status: 401, statusMessage: "Unauthorized" });
  });

  it("say what is missing when the module is not installed", () => {
    expect(() => getSession({ context: {} })).toThrow(/modules in nuxt\.config\.ts/);
  });
});
