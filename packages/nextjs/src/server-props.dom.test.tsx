// @vitest-environment jsdom
// pontive.Provider's client half in the browser: the kit loads once, when the
// server's props have come, with the domain and runtime config among them.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";

import type { StreamedProviderProps } from "./server-props";

const { loadWebComponents } = vi.hoisted(() => ({ loadWebComponents: vi.fn(async () => null) }));
vi.mock("@pontive/pontkit-loader", async (original) => ({
  ...(await original<typeof import("@pontive/pontkit-loader")>()),
  loadWebComponents,
}));
vi.mock("@pontive/oidc-client", () => ({ Auth: { name: "oidc-client" }, DEFAULT_SIGNIN_URL: "/login", DEFAULT_SIGNUP_URL: "/signup" }));

const { ServerPropsProvider } = await import("./index");

/** Renders inside an awaited act, so React retries what suspended once it can (React 19). */
async function mount(element: ReactElement): Promise<HTMLElement> {
  let container!: HTMLElement;
  await act(async () => {
    container = render(element).container;
  });
  return container;
}

class FakeProvider extends HTMLElement {
  sdk: unknown;
  appId = "";
  domain = "";
  mode = "";
  session: unknown = undefined;
  get auth() {
    return { isAuthenticated: false, resolved: false };
  }
}

beforeAll(() => {
  customElements.define("pont-provider", FakeProvider);
});

afterEach(() => {
  cleanup();
  loadWebComponents.mockClear();
});

const runtimeConfig = { url: "/api/auth/v1/frontend/runtime-config", body: { pontkit_version: "9.8.7" } };
const props: StreamedProviderProps = { appId: "app_1", domain: "/api/auth", mode: "server", session: null, runtimeConfig };

describe("ServerPropsProvider in the browser", () => {
  it("holds the kit until the server's props come, then loads it once with them", async () => {
    let resolve!: (value: StreamedProviderProps) => void;
    const serverProps = new Promise<StreamedProviderProps>((r) => (resolve = r));

    const container = await mount(createElement(ServerPropsProvider, { serverProps }, createElement("main", null, "the page")));

    expect(container.querySelector("main")?.textContent).toBe("the page");
    expect(loadWebComponents).not.toHaveBeenCalled();

    await act(async () => resolve(props));

    expect(loadWebComponents).toHaveBeenCalledTimes(1);
    expect(loadWebComponents).toHaveBeenCalledWith({ domain: "/api/auth", runtimeConfig });
  });

  it("gives the element the server's props, the session among them, and the app's own", async () => {
    const container = await mount(createElement(ServerPropsProvider, { serverProps: Promise.resolve(props), theme: "none" }, null));
    const el = container.querySelector("pont-provider") as unknown as FakeProvider & { theme?: string };

    expect(el.appId).toBe("app_1");
    expect(el.domain).toBe("/api/auth");
    expect(el.mode).toBe("server");
    expect(el.session).toBeNull();
    expect(el.theme).toBe("none");
    expect("propsPending" in el).toBe(false);
  });
});
