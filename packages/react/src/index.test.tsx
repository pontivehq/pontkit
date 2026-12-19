/** @vitest-environment jsdom */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import {
  AccountMenu,
  Approval,
  Approvals,
  Authenticated,
  BillingPortal,
  Checkout,
  PricingTable,
  OrganizationSwitcher,
  PontiveProvider,
  Signin,
  SignedIn,
  SignedOut,
  useAccountClient,
  useAuthState,
  useSdk,
  useAccessToken,
  useSignInWithRedirect,
  useSession,
} from "./index";
import type { AccountClient, AuthState, ProviderSdk, SessionChange } from "./types";

// The default SDK is @pontive/oidc-client's `Auth`; a stand-in keeps it
// recognisable and off the network.
const { defaultSdk } = vi.hoisted(() => ({ defaultSdk: { name: "oidc-client" } }));
vi.mock("@pontive/oidc-client", () => ({ Auth: defaultSdk, DEFAULT_SIGNIN_URL: "/login", DEFAULT_SIGNUP_URL: "/signup" }));

// The bindings against stand-in elements. Core's real ones need a
// bundle; what is under test here is the binding's half of the contract:
// properties assigned once defined, the SDK injected, `pont-*` events turned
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
  /** What `.effectiveAccountClient` answers. */
  static accountClient: AccountClient | undefined = undefined;
  get effectiveAccountClient(): AccountClient | undefined {
    return FakeProvider.accountClient;
  }
}

beforeAll(() => {
  customElements.define("pont-provider", FakeProvider);
  customElements.define("pont-signin", class extends FakeElement {});
  customElements.define("pont-account-menu", class extends FakeElement {});
  customElements.define("pont-organization-switcher", class extends FakeElement {});
  customElements.define("pont-checkout", class extends FakeElement {});
  customElements.define("pont-billing-portal", class extends FakeElement {});
  customElements.define("pont-pricing-table", class extends FakeElement {});
  customElements.define("pont-approvals", class extends FakeElement {});
  customElements.define("pont-approval", class extends FakeElement {});
});

beforeEach(() => {
  // Keeps loadWebComponents() off the network: "already loaded".
  const w = window as unknown as Record<string, unknown>;
  w.__pontLoaded = true;
  w.__pontCore = {};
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

describe("PontiveProvider", () => {
  it("injects @pontive/oidc-client's Auth and assigns its inputs as properties", async () => {
    render(<PontiveProvider appId="app_1" domain="/__pontive" apiBaseUrl="https://api.us.pontive.com" />);
    await flush();

    const provider = el<FakeProvider>("pont-provider");
    expect(provider.sdk).toBe(defaultSdk);
    expect(provider.appId).toBe("app_1");
    expect(provider.apiBaseUrl).toBe("https://api.us.pontive.com");
    // Inputs travel as properties, never as attributes.
    expect(provider.hasAttribute("appId")).toBe(false);
  });

  it("names the SDK's sign-in and sign-up pages, /login and /signup, unless the app names its own", async () => {
    const { rerender } = render(<PontiveProvider appId="a" domain="d" />);
    await flush();
    const provider = el<FakeProvider>("pont-provider") as FakeProvider & { signinUrl: string; signupUrl: string };
    expect([provider.signinUrl, provider.signupUrl]).toEqual(["/login", "/signup"]);

    rerender(<PontiveProvider appId="a" domain="d" signinUrl="/sign-in" signupUrl="/join" />);
    await flush();
    expect([provider.signinUrl, provider.signupUrl]).toEqual(["/sign-in", "/join"]);
  });

  it("injects the app's own sdk instead, when given one", async () => {
    const own = { name: "own" } as unknown as ProviderSdk;
    render(<PontiveProvider appId="a" domain="d" sdk={own} />);
    await flush();

    expect(el<FakeProvider>("pont-provider").sdk).toBe(own);
  });

  it("exposes the SDK it injected", async () => {
    function Probe() {
      return <span>{useSdk() === (defaultSdk as unknown) ? "default" : "none"}</span>;
    }
    render(<PontiveProvider appId="a" domain="d"><Probe /></PontiveProvider>);
    await flush();

    expect(screen.getByText("default")).toBeTruthy();
  });

  it("passes the app's API to the provider as a property", async () => {
    render(<PontiveProvider appId="a" domain="d" api={{ resource: "api://acme", scopes: ["read"] }} />);
    await flush();

    expect((el<FakeProvider>("pont-provider") as unknown as { api: unknown }).api).toEqual({
      resource: "api://acme",
      scopes: ["read"],
    });
  });

  it("gives the SDK's access token, and says which SDK it needs when there is none", async () => {
    const own = { getAccessToken: async () => "at_api" } as unknown as ProviderSdk;
    let got: Promise<string> | undefined;
    function Probe() {
      const getAccessToken = useAccessToken();
      got ??= getAccessToken();
      return null;
    }
    render(<PontiveProvider appId="a" domain="d" sdk={own}><Probe /></PontiveProvider>);
    await flush();
    await expect(got).resolves.toBe("at_api");

    let refused: Promise<unknown> | undefined;
    function Old() {
      const getAccessToken = useAccessToken();
      refused ??= getAccessToken().then(() => null, (err: unknown) => err);
      return null;
    }
    render(<PontiveProvider appId="a" domain="d" sdk={{} as unknown as ProviderSdk}><Old /></PontiveProvider>);
    await flush();
    expect(String(await refused)).toMatch(/oidc-client 1\.17\.1/);
  });

  it("signs in by redirect through the SDK, and says which SDK it needs when there is none", async () => {
    const signInWithRedirect = vi.fn(async () => undefined);
    const own = { signInWithRedirect } as unknown as ProviderSdk;
    let started: Promise<void> | undefined;
    function Probe() {
      const signIn = useSignInWithRedirect();
      started ??= signIn({ returnTo: "/account", prompt: "login" });
      return null;
    }
    render(<PontiveProvider appId="a" domain="d" sdk={own}><Probe /></PontiveProvider>);
    await flush();
    await expect(started).resolves.toBeUndefined();
    expect(signInWithRedirect).toHaveBeenCalledWith({ returnTo: "/account", prompt: "login" });

    let refused: Promise<unknown> | undefined;
    function Old() {
      const signIn = useSignInWithRedirect();
      refused ??= signIn().then(() => null, (err: unknown) => err);
      return null;
    }
    render(<PontiveProvider appId="a" domain="d" sdk={{} as unknown as ProviderSdk}><Old /></PontiveProvider>);
    await flush();
    expect(String(await refused)).toMatch(/oidc-client 1\.17\.5/);
  });

  it("follows pont-auth-changed, and shows neither branch before it resolves", async () => {
    function Probe() {
      const { isAuthenticated, resolved } = useAuthState();
      return <i>{`${resolved}/${isAuthenticated}`}</i>;
    }
    render(
      <PontiveProvider appId="a" domain="d">
        <Probe />
        <SignedIn>member</SignedIn>
        <SignedOut>stranger</SignedOut>
      </PontiveProvider>,
    );
    await flush();

    expect(screen.getByText("false/false")).toBeTruthy();
    expect(screen.queryByText("member")).toBeNull();
    expect(screen.queryByText("stranger")).toBeNull();

    fire(el("pont-provider"), "pont-auth-changed", { isAuthenticated: true, resolved: true });

    expect(screen.getByText("true/true")).toBeTruthy();
    expect(screen.getByText("member")).toBeTruthy();
    expect(screen.queryByText("stranger")).toBeNull();
  });

  it("seeds from the element's auth, for a session resolved before it mounted", async () => {
    FakeProvider.seed = { isAuthenticated: false, resolved: true };
    try {
      render(<PontiveProvider appId="a" domain="d"><SignedOut>stranger</SignedOut></PontiveProvider>);
      await flush();

      expect(screen.getByText("stranger")).toBeTruthy();
    } finally {
      FakeProvider.seed = { isAuthenticated: false, resolved: false };
    }
  });

  it("publishes the last pont-session-changed", async () => {
    function Probe() {
      const session = useSession();
      return <b>{session ? `${session.reason}:${session.organizationId}` : "none"}</b>;
    }
    render(<PontiveProvider appId="a" domain="d"><Probe /></PontiveProvider>);
    await flush();
    expect(screen.getByText("none")).toBeTruthy();

    const change: SessionChange = {
      reason: "organization-changed",
      source: "other-tab",
      isAuthenticated: true,
      organizationId: "org_2",
    };
    fire(el("pont-provider"), "pont-session-changed", change);

    expect(screen.getByText("organization-changed:org_2")).toBeTruthy();
  });

  it("hands its own events to callback props, cancelable ones included", async () => {
    const onRedirect = vi.fn((event: Event) => event.preventDefault());
    const onAuthChanged = vi.fn();
    render(<PontiveProvider appId="a" domain="d" onRedirect={onRedirect} onAuthChanged={onAuthChanged} />);
    await flush();

    const notCancelled = fire(el("pont-provider"), "pont-redirect", { url: "/app" }, true);

    expect(onRedirect).toHaveBeenCalledTimes(1);
    expect((onRedirect.mock.calls[0][0] as CustomEvent).detail).toEqual({ url: "/app" });
    expect(notCancelled).toBe(false);

    fire(el("pont-provider"), "pont-auth-changed", { isAuthenticated: true, resolved: true });
    expect(onAuthChanged).toHaveBeenCalledTimes(1);
  });

  it("redirects a signed-out visitor from <Authenticated> to signinUrl, once resolved", async () => {
    const onRedirect = vi.fn();
    render(
      <PontiveProvider appId="a" domain="d" signinUrl="/sign-in">
        <Authenticated onRedirect={onRedirect}>secret</Authenticated>
      </PontiveProvider>,
    );
    await flush();
    expect(onRedirect).not.toHaveBeenCalled();

    fire(el("pont-provider"), "pont-auth-changed", { isAuthenticated: false, resolved: true });

    expect(onRedirect).toHaveBeenCalledWith("/sign-in");
    expect(screen.queryByText("secret")).toBeNull();
  });

  it("redirects to /login, the SDK's sign-in page, when the provider names none", async () => {
    const onRedirect = vi.fn();
    render(
      <PontiveProvider appId="a" domain="d">
        <Authenticated onRedirect={onRedirect}>secret</Authenticated>
      </PontiveProvider>,
    );
    await flush();

    fire(el("pont-provider"), "pont-auth-changed", { isAuthenticated: false, resolved: true });

    expect(onRedirect).toHaveBeenCalledWith("/login");
  });

  it("exposes the element's account client, read again when the session resolves", async () => {
    FakeProvider.accountClient = undefined;
    const client = { getUser: () => null } as unknown as AccountClient;
    function Probe() {
      return <b>{useAccountClient() === client ? "client" : "no client"}</b>;
    }
    render(<PontiveProvider appId="a" domain="d"><Probe /></PontiveProvider>);
    await flush();
    expect(screen.getByText("no client")).toBeTruthy();

    FakeProvider.accountClient = client;
    fire(el("pont-provider"), "pont-auth-changed", { isAuthenticated: true, resolved: true });
    await flush();

    expect(screen.getByText("client")).toBeTruthy();
    FakeProvider.accountClient = undefined;
  });

  it("refuses a hook outside it, naming the right provider", () => {
    function Probe() {
      useAuthState();
      return null;
    }
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => render(<Probe />)).toThrow(/outside <PontiveProvider>/);
  });
});

describe("the generated widget wrappers", () => {
  it("map pont-* events to on… props, with the event, and never assign them", async () => {
    const onLogout = vi.fn((event: Event) => event.preventDefault());
    render(<AccountMenu accountSettingsUrl="/account" onLogout={onLogout} />);
    await flush();

    const menu = el("pont-account-menu") as HTMLElement & Record<string, unknown>;
    expect(menu.accountSettingsUrl).toBe("/account");
    expect(menu.onLogout).toBeUndefined();

    const notCancelled = fire(menu, "pont-logout", {}, true);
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
    fire(el("pont-organization-switcher"), "pont-organization-changed", detail);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect((second.mock.calls[0][0] as CustomEvent).detail).toEqual(detail);
  });

  it("stop listening once unmounted", async () => {
    const onOrganizationChanged = vi.fn();
    const { unmount } = render(<OrganizationSwitcher onOrganizationChanged={onOrganizationChanged} />);
    await flush();
    const switcher = el("pont-organization-switcher");
    unmount();

    switcher.dispatchEvent(new CustomEvent("pont-organization-changed", { detail: {} }));
    expect(onOrganizationChanged).not.toHaveBeenCalled();
  });

  it("give a flow widget its [part=fallback] placeholder", async () => {
    render(<Signin fallback={<span>loading…</span>} />);
    await flush();

    const host = el("pont-signin").querySelector(':scope > [part="fallback"]');
    expect(host?.textContent).toBe("loading…");
  });

  it("give a composite none: it has no fallback contract", async () => {
    const props = { fallback: <span>loading…</span> } as Record<string, unknown>;
    render(<AccountMenu {...props} />);
    await flush();

    expect(el("pont-account-menu").querySelector('[part="fallback"]')).toBeNull();
    expect(screen.queryByText("loading…")).toBeNull();
  });
});

describe("the billing wrappers", () => {
  it("assign checkout's inputs as properties and hand on its events", async () => {
    const onCheckoutCompleted = vi.fn((event: Event) => event.preventDefault());
    render(
      <Checkout
        packages="starter:monthly,annual"
        successUrl="https://app.example/billing"
        cancelUrl="https://app.example/billing"
        subject="org_1"
        layout="page"
        onCheckoutCompleted={onCheckoutCompleted}
      />,
    );
    await flush();

    const checkout = el("pont-checkout") as HTMLElement & Record<string, unknown>;
    expect(checkout.packages).toBe("starter:monthly,annual");
    expect(checkout.successUrl).toBe("https://app.example/billing");
    expect(checkout.subject).toBe("org_1");
    expect(checkout.layout).toBe("page");
    expect(checkout.hasAttribute("successUrl")).toBe(false);

    const notCancelled = fire(checkout, "pont-checkout-completed", { sessionId: "chks_1" }, true);
    expect(onCheckoutCompleted).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
  });

  it("assign the pricing table's inputs as properties and hand on its select", async () => {
    const onPricingTableSelect = vi.fn((event: Event) => event.preventDefault());
    const href = (pkg: { key: string }, frequency: string) => `/signup/${pkg.key}/${frequency}`;
    render(<PricingTable instanceId="ins_1" region="eu" frequency="annual" ctaHref={href} onPricingTableSelect={onPricingTableSelect} />);
    await flush();

    const table = el("pont-pricing-table") as HTMLElement & Record<string, unknown>;
    expect(table.instanceId).toBe("ins_1");
    expect(table.region).toBe("eu");
    expect(table.frequency).toBe("annual");
    expect(table.ctaHref).toBe(href);
    expect(table.hasAttribute("instanceId")).toBe(false);

    const notCancelled = fire(table, "pont-pricing-table-select", { packageKey: "pro", billingFrequency: "annual" }, true);
    expect(onPricingTableSelect).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
  });

  it("assign the approvals inbox's inputs as properties and hand on its open", async () => {
    const onApprovalOpen = vi.fn((event: Event) => event.preventDefault());
    render(<Approvals pageSize={25} locales="fr" onApprovalOpen={onApprovalOpen} />);
    await flush();

    const inbox = el("pont-approvals") as HTMLElement & Record<string, unknown>;
    expect(inbox.pageSize).toBe(25);
    expect(inbox.locales).toBe("fr");
    expect(inbox.hasAttribute("pageSize")).toBe(false);

    const notCancelled = fire(inbox, "pont-approval-open", { approvalRequest: "apr_1" }, true);
    expect(onApprovalOpen).toHaveBeenCalledTimes(1);
    expect(notCancelled).toBe(false);
  });

  it("assign an approval's request and source as properties and hand on its events", async () => {
    const onApprovalDecided = vi.fn();
    const onApprovalReauthenticate = vi.fn();
    render(
      <Approval
        approvalRequest="apr_1"
        source="account"
        onApprovalDecided={onApprovalDecided}
        onApprovalReauthenticate={onApprovalReauthenticate}
      />,
    );
    await flush();

    const approval = el("pont-approval") as HTMLElement & Record<string, unknown>;
    expect(approval.approvalRequest).toBe("apr_1");
    expect(approval.source).toBe("account");
    expect(approval.hasAttribute("approvalRequest")).toBe(false);

    fire(approval, "pont-approval-reauthenticate", { approvalRequest: "apr_1" });
    expect(onApprovalReauthenticate).toHaveBeenCalledTimes(1);

    fire(approval, "pont-approval-decided", { approvalRequest: "apr_1", event: "approve", request: null });
    expect(onApprovalDecided).toHaveBeenCalledTimes(1);
    expect((onApprovalDecided.mock.calls[0][0] as CustomEvent).detail.event).toBe("approve");
  });

  it("assign the portal's subject and hand on its events", async () => {
    const onBillingInvoicePaid = vi.fn();
    render(<BillingPortal subject="org_2" layout="page" onBillingInvoicePaid={onBillingInvoicePaid} />);
    await flush();

    const portal = el("pont-billing-portal") as HTMLElement & Record<string, unknown>;
    expect(portal.subject).toBe("org_2");
    expect(portal.layout).toBe("page");

    fire(portal, "pont-billing-invoice-paid", { customerId: "cus_1", invoiceId: "inv_1" });
    expect(onBillingInvoicePaid).toHaveBeenCalledTimes(1);
  });
});
