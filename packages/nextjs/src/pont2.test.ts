import { describe, it, expect } from "vitest";

// The client subpath is the React one, re-exported; it must import on a server
// (Next renders client components there too) without touching the DOM.
describe("@pontive/pontkit-nextjs/pont2", () => {
  it("re-exports the pont2 React bindings, and imports without a DOM", async () => {
    const next = await import("./pont2");
    const react = await import("@pontive/pontkit-react/pont2");

    expect(typeof window).toBe("undefined");
    expect(next.Pont2Provider).toBe(react.Pont2Provider);
    expect(next.usePont2Auth).toBe(react.usePont2Auth);
    expect(next.AccountMenu).toBe(react.AccountMenu);
  });
});
