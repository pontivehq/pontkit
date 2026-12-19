/** @vitest-environment jsdom */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { defineComponent, h, nextTick, type Component } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import {
  AccountMenu,
  AuthResolved,
  createPontive,
  PontiveProvider,
  requireAuth,
  Signin,
  SignedIn,
  SignedOut,
  useAccountClient,
  useAuth,
  useSdk,
  useSession,
} from "./index";
import { wrap } from "./wrap";
import type { AccountClient, AuthState, ProviderSdk, SessionChange } from "./types";

// The default SDK is @pontive/oidc-client's `Auth`; a stand-in keeps it
// recognisable and off the network.
const { defaultSdk } = vi.hoisted(() => ({
  defaultSdk: {
    name: "oidc-client",
    getAuthenticatedUser: () => ({ sub: "user_1", email: "ada@example.com" }),
    getOrganization: () => ({ id: "org_1", roles: ["admin"], permissions: [] as string[] }),
    getAccessToken: () => Promise.resolve("token-1"),
    signOut: (_options?: { returnTo?: string }) => Promise.resolve(),
    signInWithRedirect: (_options?: { returnTo?: string }) => Promise.resolve(),
  },
}));
vi.mock("@pontive/oidc-client", () => ({ Auth: defaultSdk, DEFAULT_SIGNIN_URL: "/login", DEFAULT_SIGNUP_URL: "/signup" }));

// The bindings against stand-in elements. Core's real ones need a bundle;
// what is under test here is the binding's half of the contract: properties
// assigned once defined, the SDK injected, `pont-*` events turned into
// listeners and the session into reactive state.

class FakeElement extends HTMLElement {}

class FakeProvider extends HTMLElement {
  sdk: unknown;
  appId = "";
  /** What `.auth` answers: the session as the element already knows it. */
  static seed: AuthState = { isAuthenticated: false, resolved: false };
  get auth(): AuthState {
    return FakeProvider.seed;
  }
  static accountClient: AccountClient | undefined = undefined;
  get effectiveAccountClient(): AccountClient | undefined {
    return FakeProvider.accountClient;
  }
}

beforeAll(() => {
  customElements.define("pont-provider", FakeProvider);
  customElements.define("pont-signin", class extends FakeElement {});
  customElements.define("pont-account-menu", class extends FakeElement {});
});

const mounted: VueWrapper[] = [];

beforeEach(() => {
  // Keeps loadWebComponents() off the network: "already loaded".
  const w = window as unknown as Record<string, unknown>;
  w.__pontLoaded = true;
  w.__pontCore = {};
  FakeProvider.seed = { isAuthenticated: false, resolved: false };
  FakeProvider.accountClient = undefined;
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const OPTIONS = { appId: "app_1", domain: "/__pontive" };

type Options = Parameters<typeof createPontive>[0];

/** Mounts `inner` inside `<PontiveProvider>`, with Pontive installed. */
function render(inner: () => unknown, options: Options = OPTIONS, plugins: unknown[] = []) {
  const Root = defineComponent({ setup: () => () => h(PontiveProvider, null, { default: inner as () => never }) });
  const wrapper = mount(Root, {
    attachTo: document.body,
    global: { plugins: [createPontive(options), ...plugins] as never[] },
  });
  mounted.push(wrapper);
  return wrapper;
}

function el<T extends HTMLElement = HTMLElement>(tag: string): T {
  const found = document.querySelector(tag);
  if (!found) throw new Error(`no <${tag}> rendered`);
  return found as T;
}

function fire<T>(target: Element, type: string, detail: T, cancelable = false): boolean {
  return target.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, cancelable }));
}

async function signIn(isAuthenticated = true) {
  fire<AuthState>(el("pont-provider"), "pont-auth-changed", { isAuthenticated, resolved: true });
  await nextTick();
}

function anyRouter() {
  return createRouter({ history: createMemoryHistory(), routes: [{ path: "/:any(.*)", component: { render: () => null } }] });
}

describe("PontiveProvider", () => {
  it("injects @pontive/oidc-client's Auth and assigns the plugin's options as properties", async () => {
    render(() => null);
    await flushPromises();

    const provider = el<FakeProvider>("pont-provider");
    expect(provider.sdk).toBe(defaultSdk);
    expect(provider.appId).toBe("app_1");
    // Inputs travel as properties, never as attributes.
    expect(provider.hasAttribute("appId")).toBe(false);
    expect(provider.hasAttribute("app-id")).toBe(false);
  });

  it("names the SDK's sign-in and sign-up pages, /login and /signup, unless the app names its own", async () => {
    render(() => null);
    await flushPromises();
    const provider = el<FakeProvider & { signinUrl: string; signupUrl: string }>("pont-provider");
    expect([provider.signinUrl, provider.signupUrl]).toEqual(["/login", "/signup"]);
    mounted.splice(0).forEach((w) => w.unmount());

    render(() => null, { ...OPTIONS, signinUrl: "/sign-in", signupUrl: "/join" });
    await flushPromises();
    const own = el<FakeProvider & { signinUrl: string; signupUrl: string }>("pont-provider");
    expect([own.signinUrl, own.signupUrl]).toEqual(["/sign-in", "/join"]);
  });

  it("injects the app's own sdk instead, when given one", async () => {
    const own = { name: "own" } as unknown as ProviderSdk;
    const Probe = defineComponent({ setup: () => () => h("span", useSdk() === own ? "own" : "other") });
    const wrapper = render(() => h(Probe), { ...OPTIONS, sdk: own });
    await flushPromises();

    expect(el<FakeProvider>("pont-provider").sdk).toBe(own);
    expect(wrapper.text()).toBe("own");
  });

  it("passes object options, the app's API among them, as properties", async () => {
    render(() => null, { ...OPTIONS, api: { resource: "api://acme", scopes: ["read"] } });
    await flushPromises();

    expect((el("pont-provider") as unknown as { api: unknown }).api).toEqual({ resource: "api://acme", scopes: ["read"] });
  });

  it("hands the app's router to the SDK, for the switch between sign-in and sign-up", async () => {
    const router = anyRouter();
    render(() => null, OPTIONS, [router]);
    await flushPromises();

    const config = (el("pont-provider") as unknown as { config?: { navigate?: (path: string) => void } }).config;
    expect(typeof config?.navigate).toBe("function");
    config!.navigate!("/signup");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/signup");
  });

  it("keeps the app's own navigate, when it gave one", async () => {
    const navigate = vi.fn();
    render(() => null, { ...OPTIONS, config: { navigate } }, [anyRouter()]);
    await flushPromises();

    expect((el("pont-provider") as unknown as { config?: { navigate?: unknown } }).config?.navigate).toBe(navigate);
  });

  it("follows a post-sign-in redirect with the router, cancelling the page load", async () => {
    const router = anyRouter();
    render(() => null, OPTIONS, [router]);
    await flushPromises();

    const loads = fire(el("pont-provider"), "pont-redirect", { url: `${location.origin}/orders?tab=open` }, true);
    await flushPromises();
    expect(loads).toBe(false);
    expect(router.currentRoute.value.fullPath).toBe("/orders?tab=open");
  });

  it("leaves a redirect to another origin, or with no router, to the element", async () => {
    render(() => null, OPTIONS, [anyRouter()]);
    await flushPromises();
    expect(fire(el("pont-provider"), "pont-redirect", { url: "https://elsewhere.example/" }, true)).toBe(true);
    mounted.splice(0).forEach((w) => w.unmount());

    render(() => null);
    await flushPromises();
    expect(fire(el("pont-provider"), "pont-redirect", { url: `${location.origin}/orders` }, true)).toBe(true);
  });

  it("leaves a redirect the router has no page for to the element", async () => {
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { render: () => null } }] });
    render(() => null, OPTIONS, [router]);
    await flushPromises();

    expect(fire(el("pont-provider"), "pont-redirect", { url: `${location.origin}/orders` }, true)).toBe(true);
    expect(router.currentRoute.value.fullPath).toBe("/");
  });

  it("leaves the SDK's routes on the app's server to the element in server mode, even under a catch-all page", async () => {
    render(() => null, { ...OPTIONS, domain: "/api/auth", mode: "server", session: null } as Options, [anyRouter()]);
    await flushPromises();

    expect(fire(el("pont-provider"), "pont-redirect", { url: `${location.origin}/api/auth/callback?code=c` }, true)).toBe(true);
    expect(fire(el("pont-provider"), "pont-redirect", { url: `${location.origin}/api/authors` }, true)).toBe(false);
  });

  it("loads a page the router has no route for, when the SDK navigates", async () => {
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign, origin: location.origin, href: location.href });
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/login", component: { render: () => null } }] });
    render(() => null, OPTIONS, [router]);
    await flushPromises();

    const config = (el("pont-provider") as unknown as { config?: { navigate?: (path: string) => void } }).config;
    config!.navigate!("/signup");
    expect(assign).toHaveBeenCalledWith("/signup");
  });

  it("says what is missing when the plugin is not installed", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => mount(PontiveProvider)).toThrow(/createPontive/);
  });
});

describe("useAuth", () => {
  function probe(options: Options = OPTIONS) {
    let api: ReturnType<typeof useAuth> | undefined;
    const Probe = defineComponent({
      setup() {
        api = useAuth();
        return () =>
          h(
            "span",
            !api!.isLoaded.value
              ? "loading"
              : api!.isSignedIn.value
                ? `in:${api!.user.value?.email}:${api!.organization.value?.id}`
                : "out",
          );
      },
    });
    const wrapper = render(() => h(Probe), options);
    return { wrapper, api: () => api! };
  }

  it("is loading until the provider resolves the session, then follows it", async () => {
    const { wrapper } = probe();
    await flushPromises();
    expect(wrapper.text()).toBe("loading");

    await signIn(false);
    expect(wrapper.text()).toBe("out");

    await signIn(true);
    expect(wrapper.text()).toBe("in:ada@example.com:org_1");

    await signIn(false);
    expect(wrapper.text()).toBe("out");
  });

  it("reads a session the provider resolved before it mounted", async () => {
    FakeProvider.seed = { isAuthenticated: true, resolved: true };
    const { wrapper } = probe();
    await flushPromises();

    expect(wrapper.text()).toBe("in:ada@example.com:org_1");
  });

  it("re-reads the organization on a session change", async () => {
    const { wrapper } = probe();
    await flushPromises();
    await signIn(true);

    vi.spyOn(defaultSdk, "getOrganization").mockReturnValue({ id: "org_2", roles: [], permissions: [] });
    fire<SessionChange>(el("pont-provider"), "pont-session-changed", {
      reason: "organization-changed",
      source: "other-tab",
      isAuthenticated: true,
      organizationId: "org_2",
    });
    await nextTick();
    expect(wrapper.text()).toBe("in:ada@example.com:org_2");
  });

  it("gets a token and signs out through the SDK", async () => {
    const { api } = probe();
    await flushPromises();
    const signOut = vi.spyOn(defaultSdk, "signOut");

    await expect(api().getToken()).resolves.toBe("token-1");
    await api().signOut({ returnTo: "/" });
    expect(signOut).toHaveBeenCalledWith({ returnTo: "/" });
  });

  it("signs in by redirect through the SDK", async () => {
    const { api } = probe();
    await flushPromises();
    const signInWithRedirect = vi.spyOn(defaultSdk, "signInWithRedirect");

    await api().signInWithRedirect({ returnTo: "/account" });
    expect(signInWithRedirect).toHaveBeenCalledWith({ returnTo: "/account" });
  });

  it("takes the user and organization from the server's session in server mode", async () => {
    const { api } = probe({
      ...OPTIONS,
      mode: "server",
      session: { user: { sub: "user_9", email: "grace@example.com" }, organization: { id: "org_9", roles: [], permissions: [] } },
    } as Options);
    await flushPromises();
    await signIn(true);

    expect(api().user.value?.sub).toBe("user_9");
    expect(api().organization.value?.id).toBe("org_9");
  });

  it("knows the session at once in server mode: the server read it for the page", async () => {
    const session = { user: { sub: "user_9", email: "grace@example.com" }, organization: { id: "org_9", roles: [], permissions: [] } };
    const signedIn = probe({ ...OPTIONS, mode: "server", session } as Options);
    expect(signedIn.wrapper.text()).toBe("in:grace@example.com:org_9");
    mounted.splice(0).forEach((w) => w.unmount());

    const signedOut = probe({ ...OPTIONS, mode: "server", session: null } as Options);
    expect(signedOut.wrapper.text()).toBe("out");

    // The element, still resolving as it upgrades, does not undo it.
    fire<AuthState>(el("pont-provider"), "pont-auth-changed", { isAuthenticated: false, resolved: false });
    await nextTick();
    expect(signedOut.wrapper.text()).toBe("out");
    expect(signedOut.api().isLoaded.value).toBe(true);
  });

  it("says what is missing outside the plugin", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const Probe = defineComponent({
      setup() {
        useAuth();
        return () => null;
      },
    });
    expect(() => mount(Probe)).toThrow(/createPontive/);
  });
});

describe("useSession and useAccountClient", () => {
  it("expose the last session change and the provider's account client", async () => {
    let session: ReturnType<typeof useSession> | undefined;
    let client: ReturnType<typeof useAccountClient> | undefined;
    const Probe = defineComponent({
      setup() {
        session = useSession();
        client = useAccountClient();
        return () => null;
      },
    });
    render(() => h(Probe));
    await flushPromises();
    expect(session!.value).toBeNull();
    expect(client!.value).toBeUndefined();

    FakeProvider.accountClient = { name: "account" } as unknown as AccountClient;
    await signIn(true);
    expect(client!.value).toBe(FakeProvider.accountClient);

    fire<SessionChange>(el("pont-provider"), "pont-session-changed", {
      reason: "refreshed",
      source: "local",
      isAuthenticated: true,
      organizationId: null,
    });
    await nextTick();
    expect(session!.value?.reason).toBe("refreshed");
  });
});

describe("SignedIn, SignedOut, AuthResolved", () => {
  it("show their fallback, then the branch the session takes", async () => {
    const wrapper = render(() => [
      h(SignedIn, null, { default: () => h("b", "in"), fallback: () => h("i", "wait-in") }),
      h(SignedOut, null, { default: () => h("b", "out") }),
      h(AuthResolved, null, { default: () => h("b", "known") }),
    ]);
    await flushPromises();
    expect(wrapper.text()).toBe("wait-in");

    await signIn(false);
    expect(wrapper.text()).toBe("outknown");

    await signIn(true);
    expect(wrapper.text()).toBe("inknown");
  });
});

describe("requireAuth", () => {
  async function app(signedIn: boolean | "later") {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: { render: () => h("p", "home") }, beforeEnter: requireAuth() },
        { path: "/login", component: { render: () => h("p", "login") } },
        { path: "/elsewhere", component: { render: () => h("p", "elsewhere") } },
      ],
    });
    // The first navigation, to /, waits for the session like any other.
    await router.push("/elsewhere");
    const wrapper = render(() => h(RouterView), OPTIONS, [router]);
    await flushPromises();
    if (signedIn !== "later") await signIn(signedIn);
    return { router, wrapper };
  }

  it("lets a signed-in user through", async () => {
    const { router, wrapper } = await app(true);
    await router.push("/");
    await flushPromises();

    expect(router.currentRoute.value.path).toBe("/");
    expect(wrapper.text()).toBe("home");
  });

  it("sends a signed-out visitor to the sign-in page, with where they were going", async () => {
    const { router } = await app(false);
    await router.push("/?tab=open");
    await flushPromises();

    expect(router.currentRoute.value.path).toBe("/login");
    expect(router.currentRoute.value.query).toEqual({ redirect_url: "/?tab=open" });
  });

  it("waits for the session before deciding", async () => {
    const { router } = await app("later");
    const navigation = router.push("/");
    await flushPromises();
    expect(router.currentRoute.value.path).not.toBe("/login");

    await signIn(false);
    await navigation;
    expect(router.currentRoute.value.path).toBe("/login");
  });

  it("says what is missing without the plugin", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: { render: () => null }, beforeEnter: requireAuth() }],
    });
    const errors: unknown[] = [];
    router.onError((err) => errors.push(err));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mounted.push(mount({ render: () => h(RouterView) }, { global: { plugins: [router] } }));
    await router.push("/").catch((err) => errors.push(err));

    expect(String(errors[0])).toMatch(/createPontive/);
  });
});

describe("the widget components", () => {
  it("assign object inputs as properties once the element is defined, and pass events on", async () => {
    const items = [{ id: "docs", label: "Docs", href: "/docs" }];
    const onAccountSettings = vi.fn();
    render(() => h(AccountMenu as Component, { items, accountSettingsUrl: "/account", onAccountSettings }));
    await flushPromises();

    const menu = el("pont-account-menu") as HTMLElement & { items?: unknown; accountSettingsUrl?: string };
    expect(menu.items).toBe(items);
    expect(menu.accountSettingsUrl).toBe("/account");
    expect(menu.hasAttribute("items")).toBe(false);

    fire(menu, "pont-account-settings", {});
    expect(onAccountSettings).toHaveBeenCalledTimes(1);
    expect(onAccountSettings.mock.calls[0][0]).toBeInstanceOf(CustomEvent);
  });

  it("take a template's kebab-case inputs as the element's camelCase properties", async () => {
    render(() => h(AccountMenu as Component, { "account-settings-url": "/me" }));
    await flushPromises();

    expect((el("pont-account-menu") as HTMLElement & { accountSettingsUrl?: string }).accountSettingsUrl).toBe("/me");
  });

  it("wait for a definition that arrives later before assigning", async () => {
    const Later = wrap("pont-later", {});
    render(() => h(Later as Component, { heading: { text: "Hi" } }));
    await flushPromises();
    expect((el("pont-later") as HTMLElement & { heading?: unknown }).heading).toBeUndefined();

    customElements.define(
      "pont-later",
      class extends HTMLElement {
        heading: unknown;
      },
    );
    await flushPromises();
    expect((el("pont-later") as HTMLElement & { heading?: unknown }).heading).toEqual({ text: "Hi" });
  });

  it("re-assign an input when it changes", async () => {
    const Host = defineComponent({
      props: { url: { type: String, required: true } },
      setup: (props) => () => h(AccountMenu as Component, { accountSettingsUrl: props.url }),
    });
    const wrapper = mount(Host, {
      props: { url: "/a" },
      attachTo: document.body,
      global: { plugins: [createPontive(OPTIONS)] },
    });
    mounted.push(wrapper);
    await flushPromises();
    await wrapper.setProps({ url: "/b" });
    await flushPromises();

    expect((el("pont-account-menu") as HTMLElement & { accountSettingsUrl?: string }).accountSettingsUrl).toBe("/b");
  });

  it("put the fallback slot in a part=fallback node the element owns", async () => {
    render(() => h(Signin as Component, null, { fallback: () => h("span", { class: "skeleton" }, "Loading…") }));
    await flushPromises();

    const host = el("pont-signin").querySelector('[part="fallback"]');
    expect(host).not.toBeNull();
    expect(host!.querySelector(".skeleton")?.textContent).toBe("Loading…");
  });

  it("keep class and style on the tag", async () => {
    render(() => h(Signin as Component, { class: "auth-card", style: "max-width: 400px" }));
    await flushPromises();

    const signin = el("pont-signin");
    expect(signin.className).toBe("auth-card");
    expect(signin.getAttribute("style")).toContain("max-width");
  });
});
