import { describe, it, expect, vi, afterEach } from "vitest";

// Importing this package on a server must not throw.
//
// It used to. `virtual-web-components.ts` declared `class SbProvider extends
// HTMLElement {}`, and `extends HTMLElement` is a runtime expression evaluated
// when the module is evaluated — so under Node the import died with
// `ReferenceError: HTMLElement is not defined` before any component rendered.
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
  it("does not throw for the element placeholders", async () => {
    const module = await import("./virtual-web-components");

    // Defined and constructible, so `wrap()`'s type parameters still resolve.
    expect(typeof module.SbProvider).toBe("function");
    expect(() => new module.SbProvider()).not.toThrow();
  });

  it("does not throw for the React entry", async () => {
    const react = await import("./frameworks/react/index");

    expect(react.Provider).toBeTypeOf("object");
    expect(react.Signin).toBeTypeOf("object");
  });

  it("does not throw for the root entry, which loads the SDK on import", async () => {
    // The root module calls loadWebComponents() at module scope. Before the
    // guard that rejected, and the .catch reported a CDN failure on a server
    // that was never going to reach a CDN.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await import("./index");
    // Let the module-scope promise settle before judging whether it complained.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(error).not.toHaveBeenCalled();
  });
});

describe("the browser-only helpers, called on a server", () => {
  it("loadWebComponents resolves to nothing instead of rejecting", async () => {
    const { loadWebComponents } = await import("./load-web-components");

    await expect(loadWebComponents()).resolves.toBeNull();
  });

  it("ensureCoreSdkLoaded resolves instead of dereferencing window", async () => {
    const { ensureCoreSdkLoaded } = await import("./utils/sdk-loaded");

    await expect(ensureCoreSdkLoaded()).resolves.toBeUndefined();
  });

  it("useAuthProvider answers null, without warning about it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { useAuthProvider } = await import("./frameworks/react/index");

    expect(useAuthProvider()).toBeNull();
    // The "Auth is not loaded yet" warning is for a browser that asked too
    // early. On a server it would fire on every render and name nothing wrong.
    expect(warn).not.toHaveBeenCalled();
  });

  // Every exported async helper goes through ensureCoreSdkLoaded, so none of
  // them may reject on a server either.
  it("the modal and locale helpers are inert", async () => {
    const react = await import("./frameworks/react/index");

    await expect(react.setLocales("en-AU")).resolves.toBeUndefined();
    await expect(react.openAccountSettingsModalAsync()).resolves.toBeUndefined();
    await expect(react.closeAccountSettingsModalAsync()).resolves.toBeUndefined();
    await expect(react.opeMemberManagementModalAsync()).resolves.toBeUndefined();
    await expect(react.closeMemberManagementModalAsync()).resolves.toBeUndefined();
  });
});
