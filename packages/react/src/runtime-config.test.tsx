// The provider and the runtime config the app's server read for the page
// (pontive-spec 52 §14.5, C1): it goes to the loader, never to the element.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement } from "react";

const { loadWebComponents } = vi.hoisted(() => ({ loadWebComponents: vi.fn(async () => null) }));
vi.mock("@pontive/pontkit-loader", async (original) => ({
  ...(await original<typeof import("@pontive/pontkit-loader")>()),
  loadWebComponents,
}));
vi.mock("@pontive/oidc-client", () => ({ Auth: { name: "oidc-client" }, DEFAULT_SIGNIN_URL: "/login", DEFAULT_SIGNUP_URL: "/signup" }));

const { PontiveProvider } = await import("./index");

class FakeProvider extends HTMLElement {
  sdk: unknown;
  appId = "";
  domain = "";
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

const runtimeConfig = {
  url: "/api/auth/v1/frontend/runtime-config",
  body: { pontkit_version: "9.8.7", branding: { show_watermark: true } },
};

describe("the provider's runtime config", () => {
  it("is handed to the loader with the domain, once", async () => {
    const { rerender } = render(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", runtimeConfig }));
    await act(async () => {});
    rerender(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", runtimeConfig }));
    await act(async () => {});

    expect(loadWebComponents).toHaveBeenCalledTimes(1);
    expect(loadWebComponents).toHaveBeenCalledWith({ domain: "/api/auth", runtimeConfig });
  });

  it("is never set on the element", async () => {
    const { container } = render(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", runtimeConfig }));
    await act(async () => {});
    const el = container.querySelector("pont-provider") as unknown as FakeProvider;

    expect(el.appId).toBe("app");
    expect(el.domain).toBe("/api/auth");
    expect("runtimeConfig" in el).toBe(false);
    expect(el.hasAttribute("runtimeconfig")).toBe(false);
  });

  it("without one, the loader reads it itself", async () => {
    render(createElement(PontiveProvider, { appId: "app", domain: "/api/auth" }));
    await act(async () => {});

    expect(loadWebComponents).toHaveBeenCalledWith({ domain: "/api/auth", runtimeConfig: undefined });
  });
});

describe("a provider whose props are still on their way (propsPending)", () => {
  it("holds the kit, then loads it once, with the props that came", async () => {
    const { rerender } = render(createElement(PontiveProvider, { propsPending: true } as never));
    await act(async () => {});
    expect(loadWebComponents).not.toHaveBeenCalled();

    rerender(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", runtimeConfig, propsPending: false }));
    await act(async () => {});
    rerender(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", runtimeConfig, propsPending: false }));
    await act(async () => {});

    expect(loadWebComponents).toHaveBeenCalledTimes(1);
    expect(loadWebComponents).toHaveBeenCalledWith({ domain: "/api/auth", runtimeConfig });
  });

  it("is never told to the element", async () => {
    const { container } = render(createElement(PontiveProvider, { appId: "app", domain: "/api/auth", propsPending: true }));
    await act(async () => {});
    const el = container.querySelector("pont-provider") as unknown as FakeProvider;

    expect("propsPending" in el).toBe(false);
    expect(el.hasAttribute("propspending")).toBe(false);
  });
});
