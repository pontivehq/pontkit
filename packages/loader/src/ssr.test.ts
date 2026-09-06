import { describe, it, expect, vi, afterEach } from "vitest";

// Importing this package on a server must not throw.
//
// It used to, in the package this one was split out of. A file of element
// placeholders declared `class PontProvider extends HTMLElement {}`, and
// `extends HTMLElement` is a runtime expression evaluated when the module is —
// so under Node the import died with `ReferenceError: HTMLElement is not
// defined` before any component rendered. Those placeholders are gone: the
// bindings now take the element types from @pontive/pontkit-core with `import
// type`, which erases. The guard stays because the failure mode does not
// depend on that file — any value evaluated at module scope can reintroduce it.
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
  it("does not throw for the loader entry", async () => {
    const module = await import("./index");

    expect(module.loadWebComponents).toBeTypeOf("function");
  });
});

describe("the browser-only helpers, called on a server", () => {
  it("loadWebComponents resolves to nothing instead of rejecting", async () => {
    const { loadWebComponents } = await import("./load-web-components");

    await expect(loadWebComponents()).resolves.toBeNull();
  });

  it("ensureCoreSdkLoaded resolves instead of dereferencing window", async () => {
    const { ensureCoreSdkLoaded } = await import("./sdk-loaded");

    await expect(ensureCoreSdkLoaded()).resolves.toBeUndefined();
  });
});
