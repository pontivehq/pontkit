import { createElement, forwardRef } from "react";
import { renderToString } from "react-dom/server";
import { describe, it, expect, vi, beforeEach } from "vitest";

// The client entry is the React one, re-exported, but for the PontiveProvider, which
// passes the App Router to the SDK. It must import on a server (Next renders
// client components there too) without touching the DOM.

const router = vi.hoisted(() => ({
  push: (path: string) => void path,
  mounted: true,
}));

vi.mock("next/navigation.js", () => ({
  useRouter: () => {
    if (!router.mounted) throw new Error("invariant expected app router to be mounted");
    return { push: router.push };
  },
}));

/** The props the React PontiveProvider was rendered with. */
const rendered = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));

vi.mock("@pontive/react", async (original) => {
  const react = await original<typeof import("@pontive/react")>();
  return {
    ...react,
    PontiveProvider: forwardRef<unknown, Record<string, unknown>>((props) => {
      rendered.props.push(props);
      return null;
    }),
  };
});

beforeEach(() => {
  rendered.props = [];
  router.mounted = true;
});

async function render(props: Record<string, unknown> = {}) {
  const { PontiveProvider } = await import("./index");
  renderToString(createElement(PontiveProvider, { appId: "app_1", domain: "/api/auth", ...props }));

  return rendered.props.at(-1)!;
}

describe("@pontive/nextjs", () => {
  it("re-exports the React bindings, and imports without a DOM", async () => {
    const next = await import("./index");
    const react = await import("@pontive/react");

    expect(typeof window).toBe("undefined");
    expect(next.PontiveProvider).not.toBe(react.PontiveProvider);
    expect(next.useAuthState).toBe(react.useAuthState);
    expect(next.AccountMenu).toBe(react.AccountMenu);
    expect(next.Signin).toBe(react.Signin);
  });
});

describe("the PontiveProvider", () => {
  it("passes the App Router's push as the SDK's navigate, with the rest as given", async () => {
    const props = await render({ signupUrl: "/signup" });

    expect(props).toMatchObject({ appId: "app_1", domain: "/api/auth", signupUrl: "/signup" });
    expect((props.config as { navigate?: unknown }).navigate).toBe(router.push);
  });

  it("keeps the app's own config, and its own navigate", async () => {
    const own = (path: string) => void path;
    const onAuthenticated = () => {};

    expect((await render({ config: { onAuthenticated } })).config).toEqual({
      onAuthenticated,
      navigate: router.push,
    });
    expect((await render({ config: { navigate: own } })).config).toEqual({ navigate: own });
  });

  it("passes none outside the App Router, where the switch loads the page", async () => {
    router.mounted = false;

    expect((await render()).config).toBeUndefined();
    expect((await render({ config: { locales: "de" } })).config).toEqual({ locales: "de" });
  });
});
