import { describe, it, expect } from "vitest";

// The client entry is the React one, re-exported; it must import on a server
// (Next renders client components there too) without touching the DOM.
describe("@pontive/nextjs", () => {
  it("re-exports the React bindings, and imports without a DOM", async () => {
    const next = await import("./index");
    const react = await import("@pontive/react");

    expect(typeof window).toBe("undefined");
    expect(next.Provider).toBe(react.Provider);
    expect(next.useAuthState).toBe(react.useAuthState);
    expect(next.AccountMenu).toBe(react.AccountMenu);
  });
});
