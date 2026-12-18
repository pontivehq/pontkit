// pontive.Provider's client half: the page renders before the server's props
// come, the kit waits for them, and the server names the kit's files once it
// has them (pontive-spec 61 §6, 52 §14.5).
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

import type { StreamedProviderProps } from "./server-props";

const { ServerPropsProvider, SignedIn, SignedOut } = await import("./index");

const JS = "https://assets.example.com/pontkit-core/9.8.7/index.mjs";
const CSS = "https://assets.example.com/pontkit-core/9.8.7/styles.css";

const props: StreamedProviderProps = {
  appId: "app_1",
  domain: "/api/auth",
  mode: "server",
  session: null,
  runtimeConfig: {
    url: "/api/auth/v1/frontend/runtime-config",
    body: { pontkit_version: "9.8.7", assets: { js: JS, css: CSS }, integrity: { js: "sha384-aaaa", css: "sha384-bbbb" } },
  },
};

/** A promise React reads at once, as the RSC payload gives one that has resolved. */
function settled<T>(value: T): Promise<T> {
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

/** A promise that never settles: the server is still reading. */
const pending = new Promise<StreamedProviderProps>(() => {});

function page(serverProps: Promise<StreamedProviderProps>, own: Record<string, unknown> = {}) {
  return createElement(
    ServerPropsProvider,
    { serverProps, ...own },
    createElement("main", null, "the page"),
    createElement(SignedIn, null, "member"),
    createElement(SignedOut, null, "visitor"),
  );
}

/** The `<link>` tags in `html`, each as a set of its attributes. */
function links(html: string): Record<string, string>[] {
  return [...html.matchAll(/<link ([^>]*?)\/?>/g)].map((m) =>
    Object.fromEntries([...m[1]!.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)].map((a) => [a[1]!.toLowerCase(), a[2]!])),
  );
}

describe("ServerPropsProvider on the server", () => {
  it("renders the page at once, while the server's props are still being read", () => {
    const html = renderToString(page(pending));

    expect(html).toContain("<pont-provider>");
    expect(html).toContain("<main>the page</main>");
    // Neither side before the session is known.
    expect(html).not.toContain("member");
    expect(html).not.toContain("visitor");
  });

  it("names the kit's files once the props have come, as the loader will ask for them", () => {
    const found = links(renderToString(page(settled(props))));

    expect(found).toContainEqual({ rel: "modulepreload", href: JS, crossorigin: "", integrity: "sha384-aaaa" });
    expect(found).toContainEqual({ rel: "preload", href: CSS, as: "style", crossorigin: "", integrity: "sha384-bbbb" });
    expect(found).toContainEqual({ rel: "preload", href: "/api/auth/v1/frontend/theme", as: "style" });
  });

  it("names no theme when the app links none", () => {
    const hrefs = links(renderToString(page(settled(props), { theme: "none" }))).map((l) => l.href);

    expect(hrefs).toContain(JS);
    expect(hrefs).not.toContain("/api/auth/v1/frontend/theme");
  });

  it("writes none of the server's props on the element", () => {
    const html = renderToString(page(settled(props)));

    expect(html).not.toMatch(/app-?id=|runtime-?config=|props-?pending=|session=/i);
  });
});
