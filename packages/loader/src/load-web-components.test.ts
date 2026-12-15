// @vitest-environment jsdom
//
// The loader in a browser: which runtime config it uses, what it asks for, and
// in which order it fetches and runs the kit (pontive-spec 52 §14.5, C1).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageRuntimeConfig } from "./runtime-config";

const JS = "https://assets.example.com/pontkit-core/9.8.7/index.mjs";
const CSS = "https://assets.example.com/pontkit-core/9.8.7/styles.css";
const SRI_JS = "sha384-aaaa";
const SRI_CSS = "sha384-bbbb";
const BODY = {
  pontkit_version: "9.8.7",
  source: "deployment",
  assets: { js: JS, css: CSS },
  integrity: { js: SRI_JS, css: SRI_CSS },
  branding: { show_watermark: true },
};
const PAGE: PageRuntimeConfig = { url: "/api/auth/v1/frontend/runtime-config", body: BODY };

/** A fresh copy of the loader: its one load per page is module state. */
async function loader() {
  vi.resetModules();
  return import("./load-web-components");
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const stylesheet = () => document.head.querySelector<HTMLLinkElement>('link[rel="stylesheet"]');
const modulePreload = () => document.head.querySelector<HTMLLinkElement>('link[rel="modulepreload"]');
const moduleScript = () => document.head.querySelector<HTMLScriptElement>('script[type="module"]');

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.head.replaceChildren();
  delete window.__pontLoaded;
  delete window.__pontLoading;
  delete window.__pontCore;
  delete window.__pontRuntimeConfig;
  delete window.__pontRuntimeConfigUrl;
  fetchSpy = vi.fn(async () => new Response("{}", { status: 404 }));
  vi.stubGlobal("fetch", fetchSpy);
  // jsdom has no modulepreload; a browser does.
  vi.spyOn(DOMTokenList.prototype, "supports").mockImplementation((token: string) => token === "modulepreload");
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the runtime config the page arrived with", () => {
  it("is used without asking, and handed to the kit before it is imported", async () => {
    const { loadWebComponents } = await loader();
    void loadWebComponents({ domain: "/api/auth", runtimeConfig: PAGE });
    await flush();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.__pontRuntimeConfig).toEqual({ url: PAGE.url, body: BODY });
    // The platform's own location first, with the release's hashes.
    expect(stylesheet()?.href).toBe(CSS);
    expect(stylesheet()?.integrity).toBe(SRI_CSS);
    expect(stylesheet()?.crossOrigin).toBe("anonymous");
  });

  it("fetches the module while the stylesheet loads, and runs it only after", async () => {
    const { loadWebComponents } = await loader();
    void loadWebComponents({ domain: "/api/auth", runtimeConfig: PAGE });
    await flush();

    expect(modulePreload()?.href).toBe(JS);
    expect(modulePreload()?.integrity).toBe(SRI_JS);
    expect(modulePreload()?.crossOrigin).toBe("anonymous");
    expect(moduleScript()).toBeNull();

    stylesheet()!.dispatchEvent(new Event("load"));
    await flush();
    expect(moduleScript()?.src).toBe(JS);
    expect(moduleScript()?.integrity).toBe(SRI_JS);
  });

  it("is asked for as without it when the loader would not trust it", async () => {
    for (const body of [{ ...BODY, pontkit_version: "^9" }, "not a config", null]) {
      document.head.replaceChildren();
      delete window.__pontLoading;
      delete window.__pontRuntimeConfig;
      fetchSpy.mockClear();
      const { loadWebComponents } = await loader();
      void loadWebComponents({ domain: "/api/auth", runtimeConfig: { url: PAGE.url, body } });
      await flush();

      expect(fetchSpy).toHaveBeenCalled();
      expect(String(fetchSpy.mock.calls[0]![0])).toBe("/api/auth/v1/frontend/runtime-config");
      expect(window.__pontRuntimeConfig).toBeUndefined();
    }
  });

  it("without one, the loader asks before it loads anything", async () => {
    const { loadWebComponents } = await loader();
    void loadWebComponents({ domain: "/api/auth" });
    await flush();

    expect(fetchSpy).toHaveBeenCalled();
    expect(window.__pontRuntimeConfig).toBeUndefined();
  });
});

describe("kitPreloads", () => {
  it("names the module and stylesheet the loader tries first, with their hashes", async () => {
    const { kitPreloads } = await loader();
    expect(kitPreloads(PAGE)).toEqual({
      module: { href: JS, integrity: SRI_JS },
      style: { href: CSS, integrity: SRI_CSS },
    });
  });

  it("names the first public CDN for the version when the platform names no location", async () => {
    const { kitPreloads } = await loader();
    expect(kitPreloads({ url: PAGE.url, body: { pontkit_version: "9.8.7" } })).toEqual({
      module: { href: "https://cdn.jsdelivr.net/npm/@pontive/pontkit-core@9.8.7/dist/index.mjs" },
      style: { href: "https://cdn.jsdelivr.net/npm/@pontive/pontkit-core@9.8.7/dist/styles.css" },
    });
  });

  it("names nothing for a config the loader would not trust, or none", async () => {
    const { kitPreloads } = await loader();
    expect(kitPreloads({ url: PAGE.url, body: { pontkit_version: "latest" } })).toBeNull();
    expect(kitPreloads(undefined)).toBeNull();
  });
});
