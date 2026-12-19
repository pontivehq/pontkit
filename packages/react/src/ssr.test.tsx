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

    expect(react.PontiveProvider).toBeTypeOf("object");
    expect(react.Signin).toBeTypeOf("object");
    expect(react.AccountMenu).toBeTypeOf("object");
  });
});

describe("rendering on a server", () => {
  it("renders the provider and a widget as plain tags", async () => {
    const { renderToString } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { PontiveProvider, Signin, SignedIn } = await import("./index");

    const html = renderToString(
      createElement(
        PontiveProvider,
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

describe("the runtime config the server read for the page (pontive-spec 52 §14.5, C1)", () => {
  const JS = "https://assets.example.com/pontkit-core/9.8.7/index.mjs";
  const CSS = "https://assets.example.com/pontkit-core/9.8.7/styles.css";
  const runtimeConfig = {
    url: "/api/auth/v1/frontend/runtime-config",
    body: { pontkit_version: "9.8.7", assets: { js: JS, css: CSS }, integrity: { js: "sha384-aaaa", css: "sha384-bbbb" } },
  };

  async function render(props: Record<string, unknown>) {
    const { renderToString } = await import("react-dom/server");
    const { createElement } = await import("react");
    const { PontiveProvider, Signin } = await import("./index");
    return renderToString(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", ...props } as never, createElement(Signin)));
  }

  /** The `<link>` tags in `html`, each as a set of its attributes, so the order React writes them in doesn't matter. */
  function links(html: string): Record<string, string>[] {
    return [...html.matchAll(/<link ([^>]*?)\/?>/g)].map((m) =>
      Object.fromEntries([...m[1]!.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)].map((a) => [a[1]!.toLowerCase(), a[2]!])),
    );
  }

  it("names the kit's module, stylesheet and theme in the page, as the loader and provider will ask for them", async () => {
    const found = links(await render({ runtimeConfig }));

    expect(found).toContainEqual({ rel: "modulepreload", href: JS, crossorigin: "", integrity: "sha384-aaaa" });
    expect(found).toContainEqual({ rel: "preload", href: CSS, as: "style", crossorigin: "", integrity: "sha384-bbbb" });
    expect(found).toContainEqual({ rel: "preload", href: "/api/auth/v1/frontend/theme", as: "style" });
  });

  it("names no theme when the provider links none, and nothing without a runtime config", async () => {
    expect(links(await render({ runtimeConfig, theme: "none" })).map((l) => l.href)).not.toContain("/api/auth/v1/frontend/theme");
    expect(links(await render({}))).toEqual([]);
    expect(links(await render({ runtimeConfig: { url: runtimeConfig.url, body: { pontkit_version: "latest" } } }))).toEqual([]);
  });

  it("never writes it on the element", async () => {
    const html = await render({ runtimeConfig });
    expect(html).not.toMatch(/runtime-?config=/i);
    expect(html).toContain("<pont-provider>");
  });
});
