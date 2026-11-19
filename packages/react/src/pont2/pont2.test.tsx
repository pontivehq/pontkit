/** @vitest-environment jsdom */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import {
  AccountMenu,
  Authenticated,
  OrganizationSwitcher,
  Pont2Provider,
  Signin,
  SignedIn,
  SignedOut,
  usePont2Auth,
  usePont2Sdk,
  usePont2Session,
} from "./index";
import { Provider } from "../index";
import { resetProviderPresence } from "../coexistence";
import type { AuthState, ProviderSdk, SessionChange } from "./types";

// The pont2 subpath against stand-in elements. Core's real ones need a
// bundle; what is under test here is the binding's half of the contract:
// properties assigned once defined, the SDK injected, `pont2-*` events turned
// into callbacks and React context.

class FakeElement extends HTMLElement {}

class FakeProvider extends HTMLElement {
  sdk: unknown;
  appId = "";
  apiBaseUrl = "";
  /** What `.auth` answers: the session as the element already knows it. */
  static seed: AuthState = { isAuthenticated: false, resolved: false };
  get auth(): AuthState {
    return FakeProvider.seed;
  }
}

beforeAll(() => {
  customElements.define("pont2-provider", FakeProvider);
  customElements.define("pont2-signin", class extends FakeElement {});
  customElements.define("pont2-account-menu", class extends FakeElement {});
  customElements.define("pont2-organization-switcher", class extends FakeElement {});
  customElements.define("pont-provider", class extends FakeElement {});
});

const bundleSdk = { name: "bundle" } as unknown as ProviderSdk;

beforeEach(() => {
  // What the loader leaves on the window once the bundle has loaded; also
  // keeps loadWebComponents() off the network.
  const w = window as unknown as Record<string, unknown>;
  w.__pontLoaded = true;
  w.__pontCoreSdk = { Auth: bundleSdk };
  resetProviderPresence();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const flush = () => act(async () => {});

function el<T extends HTMLElement = HTMLElement>(tag: string): T {
  const found = document.querySelector(tag);
  if (!found) throw new Error(`no <${tag}> rendered`);
  return found as T;
}

function fire<T>(target: Element, type: string, detail: T, cancelable = false) {
  let result = true;
  act(() => {
    result = target.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, cancelable }));
  });
  return result;
}

describe("Pont2Provider", () => {
  it("injects the loaded bundle's Auth and assigns its inputs as properties", async () => {
    render(<Pont2Provider appId="app_1" domain="/__pontive" apiBaseUrl="https://api.us.pontive.com" />);
    await flush();

    const provider = el<FakeProvider>("pont2-provider");
    expect(provider.sdk).toBe(bundleSdk);
    expect(provider.appId).toBe("app_1");
    expect(provider.apiBaseUrl).toBe("https://api.us.pontive.com");
    // Inputs travel as properties, never as attributes.
    expect(provider.hasAttribute("appId")).toBe(false);
  });

  it("injects the app's own sdk instead, when given one", async () => {
    const own = { name: "own" } as unknown as ProviderSdk;
    render(<Pont2Provider appId="a" domain="d" sdk={own} />);
    await flush();

    expect(el<FakeProvider>("pont2-provider").sdk).toBe(own);
  });

  it("exposes the SDK it injected", async () => {
    function Probe() {
      return <span>{usePont2Sdk() === bundleSdk ? "bundle" : "none"}</span>;
    }
    render(<Pont2Provider appId="a" domain="d"><Probe /></Pont2Provider>);
    await flush();

    expect(screen.getByText("bundle")).toBeTruthy();
  });

  it("follows pont2-auth-changed, and shows neither branch before it resolves", async () => {
    function Probe() {
      const { isAuthenticated, resolved } = usePont2Auth();
      return <i>{`${resolved}/${isAuthenticated}`}</i>;
    }
    render(
      <Pont2Provider appId="a" domain="d">
        <Probe />
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </Pont2Provider>,
    );
    await flush();

    expect(screen.getByText("false/false")).toBeTruthy();
    expect(screen.queryByText("member")).toBeNull();
    expect(screen.queryByText("stranger")).toBeNull();

    fire(el("pont2-provider"), "pont2-auth-changed", { isAuthenticated: true, resolved: true });

    expect(screen.getByText("true/true")).toBeTruthy();
    expect(screen.getByText("member")).toBeTruthy();
    expect(screen.queryByText("stranger")).toBeNull();
  });

  it("seeds from the element's auth, for a session resolved before it mounted", async () => {
    FakeProvider.seed = { isAuthenticated: false, resolved: true };
    try {
      render(<Pont2Provider appId="a" domain="d"><SignedOut>stranger</SignedOut></Pont2Provider>);
      await flush();

      expect(screen.getByText("stranger")).toBeTruthy();
    } finally {
      FakeProvider.seed = { isAuthenticated: false, resolved: false };
    }
  });

  it("publishes the last pont2-session-changed", async () => {
    function Probe() {
      const session = usePont2Session();
      return <b>{session ? `${session.reason}:${session.organizationId}` : "none"}</b>;
    }
    render(<Pont2Provider appId="a" domain="d"><Probe /></Pont2Provider>);
    await flush();
    expect(screen.getByText("none")).toBeTruthy();

    const change: SessionChange = {
      reason: "organization-changed",
      source: "other-tab",
      isAuthenticated: true,
      organizationId: "org_2",
    };
    fire(el("pont2-provider"), "pont2-session-changed", change);

    expect(screen.getByText("organization-changed:org_2")).toBeTruthy();
  });

  it("hands its own events to callback props, cancelable ones included", async () => {
    const onRedirect = vi.fn((event: Event) => event.preventDefault());
    const onAuthChanged = vi.fn();
    render(<Pont2Provider appId="a" domain="d" onRedirect={onRedirect} onAuthChanged={onAuthChanged} />);
    await flush();

    const notCancelled = fire(el("pont2-provider"), "pont2-redirect", { url: "/app" }, true);

    expect(onRedirect).toHaveBeenCalledTimes(1);
    expect((onRedirect.mock.calls[0][0] as CustomEvent).detail).toEqual({ url: "/app" });
    expect(notCancelled).toBe(false);

    fire(el("pont2-provider"), "pont2-auth-changed", { isAuthenticated: true, resolved: true });
    expect(onAuthChanged).toHaveBeenCalledTimes(1);
  });

  it("redirects a signed-out visitor from <Authenticated> to signinUrl, once resolved", async () => {
    const onRedirect = vi.fn();
    render(
      <Pont2Provider appId="a" domain="d" signinUrl="/sign-in">
        <Authenticated onRedirect={onRedirect}>secret</Authenticated>
      </Pont2Provider>,
    );
    await flush();
    expect(onRedirect).not.toHaveBeenCalled();

    fire(el("pont2-provider"), "pont2-auth-changed", { isAuthenticated: false, resolved: true });

    expect(onRedirect).toHaveBeenCalledWith("/sign-in");
    expect(screen.queryByText("secret")).toBeNull();
  });

  it("refuses a hook outside it, naming the right provider", () => {
    function Probe() {
      usePont2Auth();
      return null;
    }
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => render(<Probe />)).toThrow(/outside <Pont2Provider>/);
  });
});

describe("one provider per page (W-15)", () => {
  it("warns once when the legacy Provider is mounted beside Pont2Provider", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(
      <>
        <Provider env={{ domain: "d", appId: "a" } as never} />
        <Pont2Provider appId="a" domain="d" />
        <Pont2Provider appId="a" domain="d" />
      </>,
    );
    await flush();

    const ours = warn.mock.calls.filter(([m]) => String(m).includes("mounted together"));
    expect(ours).toHaveLength(1);
  });

  it("stays quiet for either one alone", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<Pont2Provider appId="a" domain="d" />);
    await flush();

    expect(warn.mock.calls.some(([m]) => String(m).includes("mounted together"))).toBe(false);
  });
});

describe("the generated widget wrappers", () => {
  it("map pont2-* events to on… props, with the event, and never assign them", async () => {
    const onLogout = vi.fn((event: Event) => event.preventDefault());
    render(<AccountMenu accountSettingsUrl="/account" onLogout={onLogout} />);
    await flush();

    const menu = el("pont2-account-menu") as HTMLElement & Record<string, unknown>;
    expect(menu.accountSettingsUrl).toBe("/account");
    expect(menu.onLogout).toBeUndefined();

    const notCancelled = fire(menu, "pont2-logout", {}, true);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
  });

  it("call the latest callback without subscribing twice", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(<OrganizationSwitcher onOrganizationChanged={first} />);
    await flush();
    rerender(<OrganizationSwitcher onOrganizationChanged={second} />);
    await flush();

    const detail = { organizationId: "org_1", roles: [], permissions: [] };
    fire(el("pont2-organization-switcher"), "pont2-organization-changed", detail);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect((second.mock.calls[0][0] as CustomEvent).detail).toEqual(detail);
  });

  it("stop listening once unmounted", async () => {
    const onOrganizationChanged = vi.fn();
    const { unmount } = render(<OrganizationSwitcher onOrganizationChanged={onOrganizationChanged} />);
    await flush();
    const switcher = el("pont2-organization-switcher");
    unmount();

    switcher.dispatchEvent(new CustomEvent("pont2-organization-changed", { detail: {} }));
    expect(onOrganizationChanged).not.toHaveBeenCalled();
  });

  it("give a flow widget its [part=fallback] placeholder", async () => {
    render(<Signin fallback={<span>loading…</span>} />);
    await flush();

    const host = el("pont2-signin").querySelector(':scope > [part="fallback"]');
    expect(host?.textContent).toBe("loading…");
  });

  it("give a composite none: it has no fallback contract", async () => {
    const props = { fallback: <span>loading…</span> } as Record<string, unknown>;
    render(<AccountMenu {...props} />);
    await flush();

    expect(el("pont2-account-menu").querySelector('[part="fallback"]')).toBeNull();
    expect(screen.queryByText("loading…")).toBeNull();
  });
});
