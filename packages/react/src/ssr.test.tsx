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
  });
});

describe("the browser-only helpers, called on a server", () => {
  it("useAuthProvider answers null, without warning about it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { useAuthProvider } = await import("./index");

    expect(useAuthProvider()).toBeNull();
    // The "Auth is not loaded yet" warning is for a browser that asked too
    // early. On a server it would fire on every render and name nothing wrong.
    expect(warn).not.toHaveBeenCalled();
  });

  // Every exported async helper goes through ensureCoreSdkLoaded, so none of
  // them may reject on a server either.
  it("the modal and locale helpers are inert", async () => {
    const react = await import("./index");

    await expect(react.setLocales("en-AU")).resolves.toBeUndefined();
    await expect(react.openAccountSettingsModalAsync()).resolves.toBeUndefined();
    await expect(react.closeAccountSettingsModalAsync()).resolves.toBeUndefined();
    await expect(react.opeMemberManagementModalAsync()).resolves.toBeUndefined();
    await expect(react.closeMemberManagementModalAsync()).resolves.toBeUndefined();
  });
});
