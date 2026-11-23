// @vitest-environment node

import { describe, it, expect, vi, afterEach } from "vitest";

// Importing this package on a server must not throw.
//
// It used to. a file of element placeholders declared `class PontProvider extends
// HTMLElement {}`, and `extends HTMLElement` is a runtime expression evaluated
// when the module is — so under Node the import died with `ReferenceError:
// HTMLElement is not defined` before any component rendered.
//
// The consequence fell on consumers rather than on us. Next.js renders client
// components on the server too, so `"use client"` was no defence: every widget
// had to be wrapped in `dynamic(..., { ssr: false })` to keep the import out of
// the server bundle. That is boilerplate in their code standing in for a guard
// in ours.
//
// These run in vitest's `node` environment, where `window`, `document` and
// `HTMLElement` genuinely do not exist — the same conditions a server renderer
// provides, rather than a simulation of them.

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("the environment these tests assert about", () => {
  it("has no DOM, which is the whole premise", () => {
    expect(typeof HTMLElement).toBe("undefined");
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });
});

describe("importing on a server", () => {
  it("does not throw for the React entry", async () => {
    const react = await import("./index");

    expect(react.Provider).toBeTypeOf("object");
    expect(react.Signin).toBeTypeOf("object");
    expect(react.AccountMenu).toBeTypeOf("object");
  });
});

describe("rendering on a server", () => {
  it("renders the provider and a widget as plain tags", async () => {
    const { renderToString } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { Provider, Signin, SignedIn } = await import("./index");

    const html = renderToString(
      createElement(
        Provider,
        { appId: "app", domain: "/__pontive" },
        createElement(Signin, { fallback: "loading" }),
        createElement(SignedIn, null, "member"),
      ),
    );

    expect(html).toContain("<pont-provider>");
    expect(html).toContain("<pont-signin></pont-signin>");
    // Neither branch before the session is known; there is none on a server.
    expect(html).not.toContain("member");
  });
});
