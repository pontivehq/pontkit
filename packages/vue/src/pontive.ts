import {
  computed,
  inject,
  reactive,
  readonly,
  shallowRef,
  type App,
  type ComputedRef,
  type InjectionKey,
  type Plugin,
  type ShallowRef,
} from "vue";
import { Auth, DEFAULT_SIGNIN_URL, DEFAULT_SIGNUP_URL } from "@pontive/oidc-client";
import type { Organization, User } from "@pontive/oidc-client";
import { loadWebComponents } from "@pontive/pontkit-loader";
import type { PontProviderElement } from "./elements.generated";
import type { AccountClient, AuthState, ProviderInputProps, ProviderSdk, SessionChange } from "./types";

export type { Organization, User } from "@pontive/oidc-client";

/**
 * `createPontive()`'s options: `<pont-provider>`'s inputs (pontkit-core
 * docs/kit/provider.md), `appId` and `domain` required, and the SDK.
 */
export interface PontiveOptions extends ProviderInputProps {
  /** The auth SDK. Default: `Auth` from `@pontive/oidc-client`. */
  sdk?: ProviderSdk;
}

/** Who is signed in, as the app's components and guards read it. */
export interface PontiveAuthState {
  /** False until the session is known: act on nothing before it. */
  isLoaded: boolean;
  isSignedIn: boolean;
  /** The signed-in user's claims, or null. */
  user: User | null;
  /** The organization the session acts in, with the user's roles and permissions there, or null. */
  organization: Organization | null;
  /** The last session change, here or in another tab, or null before the first. */
  lastChange: SessionChange | null;
}

/** What `createPontive()` provides to the app: one per app. */
export interface PontiveContext {
  readonly options: Readonly<PontiveOptions>;
  readonly sdk: ProviderSdk;
  /** The sign-in page: `signinUrl`, else the SDK's `/login`. */
  readonly signinUrl: string;
  /** The sign-up page: `signupUrl`, else the SDK's `/signup`. */
  readonly signupUrl: string;
  readonly state: Readonly<PontiveAuthState>;
  /** The `<pont-provider>` element, once `<PontiveProvider>` has mounted. */
  readonly element: ShallowRef<PontProviderElement | null>;
  /** Resolves once the session is known (immediately if it is). */
  whenLoaded(): Promise<void>;
  /** For `<PontiveProvider>`: the element's `pont-auth-changed`. */
  setAuth(auth: AuthState): void;
  /** For `<PontiveProvider>`: the element's `pont-session-changed`. */
  setSession(change: SessionChange): void;
  /** For `<PontiveProvider>`: the element it rendered. */
  setElement(element: PontProviderElement | null): void;
}

export const PONTIVE_KEY: InjectionKey<PontiveContext> = Symbol("pontive");

/** Reads the SDK's own answer; nothing when it is not configured yet or in server mode. */
function safely<T>(read: () => T): T | null {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
}

function createContext(options: PontiveOptions): PontiveContext {
  const sdk = options.sdk ?? (Auth as unknown as ProviderSdk);
  const browserSdk = sdk as ProviderSdk & {
    getAuthenticatedUser?: () => User | null;
    getOrganization?: () => Organization | null;
  };
  const state = reactive<PontiveAuthState>({
    isLoaded: false,
    isSignedIn: false,
    user: null,
    organization: null,
    lastChange: null,
  });
  const element = shallowRef<PontProviderElement | null>(null);

  let loaded: () => void = () => {};
  const loadedPromise = new Promise<void>((resolve) => {
    loaded = resolve;
  });

  /** The user and organization, from the server's session in server mode, else from the SDK. */
  function readIdentity(): void {
    if (!state.isSignedIn) {
      state.user = null;
      state.organization = null;
      return;
    }
    if (options.mode === "server") {
      const session = options.session;
      state.user = session ? ({ ...session.user } as User) : null;
      state.organization = session?.organization ? { ...session.organization } : null;
      return;
    }
    state.user = safely(() => browserSdk.getAuthenticatedUser?.() ?? null);
    state.organization = safely(() => browserSdk.getOrganization?.() ?? null);
  }

  // Server mode: the app's server read the session for this page, so it is
  // known from the start, on the server's render and on the page's first one
  // alike (Nuxt renders on the server, and hydrates what it rendered).
  if (options.mode === "server") {
    state.isLoaded = true;
    state.isSignedIn = !!options.session;
    readIdentity();
    loaded();
  }

  return {
    options,
    sdk,
    signinUrl: options.signinUrl || DEFAULT_SIGNIN_URL,
    signupUrl: options.signupUrl || DEFAULT_SIGNUP_URL,
    state: readonly(state) as Readonly<PontiveAuthState>,
    element,
    whenLoaded: () => loadedPromise,
    setAuth(auth) {
      // A state still resolving never undoes one already known.
      if (!auth.resolved && state.isLoaded) return;
      state.isSignedIn = !!auth.isAuthenticated;
      state.isLoaded = state.isLoaded || !!auth.resolved;
      readIdentity();
      if (state.isLoaded) loaded();
    },
    setSession(change) {
      state.lastChange = { ...change };
      readIdentity();
    },
    setElement(next) {
      element.value = next;
    },
  };
}

/**
 * The Vue plugin: Pontive for the whole app.
 *
 * ```ts
 * app.use(createPontive({ domain: "/__pontive", appId: import.meta.env.PONTIVE_CLIENT_ID }));
 * app.use(router);
 * ```
 *
 * It holds the options and the session state that `useAuth()`, the controls
 * and `requireAuth()` read, and starts loading the widgets. Render
 * `<PontiveProvider>` once, at the root of the app (around `<RouterView />`):
 * it puts `<pont-provider>` on the page with these options and the SDK, and
 * keeps the state up to date. Install it before the router, whose first
 * navigation may already run `requireAuth()`.
 */
export function createPontive(options: PontiveOptions): Plugin {
  return {
    install(app: App) {
      const context = createContext(options);
      app.provide(PONTIVE_KEY, context);
      // In the browser only, and fire-and-forget: the provider makes the same
      // call on mount, and the first one on a page decides.
      if (typeof window !== "undefined") {
        loadWebComponents({ domain: options.domain, runtimeConfig: options.runtimeConfig }).catch(console.error);
      }
    },
  };
}

/** The app's Pontive, or an error that says what is missing. */
export function usePontive(caller: string): PontiveContext {
  const context = inject(PONTIVE_KEY, null);
  if (!context) {
    throw new Error(
      `${caller} needs Pontive: app.use(createPontive({ appId, domain })) from @pontive/vue, ` +
        "and <PontiveProvider> at the root of the app.",
    );
  }
  return context;
}

/** What `useAuth()` gives: the session, reactive, and the calls on it. */
export interface UseAuthReturn {
  isLoaded: ComputedRef<boolean>;
  isSignedIn: ComputedRef<boolean>;
  user: ComputedRef<User | null>;
  organization: ComputedRef<Organization | null>;
  /**
   * A current access token to call your API with, the session's own,
   * refreshed first when it is due; with `api` in the options, addressed to
   * that API (pontive-spec 61 §7.2):
   *
   * ```ts
   * const res = await fetch("/api/data", {
   *   headers: { Authorization: `Bearer ${await getToken()}` },
   * });
   * ```
   *
   * Rejects when no one is signed in. Browser mode only: in server mode the
   * app's server holds the session and calls its API itself.
   */
  getToken(): Promise<string>;
  /** Signs out here and at Pontive, then goes to `returnTo` (default: the app's sign-out page). */
  signOut(options?: { returnTo?: string }): Promise<void>;
  /**
   * Sends the user to the instance's hosted sign-in page and back, for a
   * public app (pontive-spec 06 W6): the authorization code flow with PKCE,
   * finished when the hosted page sends the browser back to the app's root
   * (or `redirectUri`), then on to `returnTo` through the router.
   *
   * ```ts
   * const { signInWithRedirect } = useAuth();
   * await signInWithRedirect({ returnTo: "/account" });
   * ```
   *
   * Browser mode only: in server mode, link to the app server's login route.
   */
  signInWithRedirect(options?: SignInWithRedirectOptions): Promise<void>;
}

/** `signInWithRedirect()`'s options: `@pontive/oidc-client`'s `RedirectSignInOptions`. */
export interface SignInWithRedirectOptions {
  /** Where the app goes once signed in: a path on this origin. Defaults to the page that started the sign-in. */
  returnTo?: string;
  /** The user's email address or login ID, filled in on the hosted page. */
  loginHint?: string;
  /** The organization to sign in to. */
  organizationId?: string;
  /** `login` asks for the user's credentials again; `create` opens sign-up. */
  prompt?: "login" | "create";
  /** The scope to ask for. Defaults to the configured one, with the API's scopes. */
  scope?: string | string[];
}

/**
 * The session in a component, reactive:
 *
 * ```vue
 * <script setup lang="ts">
 * const { isSignedIn, user, getToken } = useAuth();
 * </script>
 * ```
 */
export function useAuth(): UseAuthReturn {
  const { state, sdk } = usePontive("useAuth()");
  const calls = sdk as ProviderSdk & {
    getAccessToken?: () => Promise<string>;
    signOut?: (options?: { returnTo?: string }) => Promise<void>;
    signInWithRedirect?: (options?: SignInWithRedirectOptions) => Promise<void>;
  };

  return {
    isLoaded: computed(() => state.isLoaded),
    isSignedIn: computed(() => state.isSignedIn),
    user: computed(() => state.user),
    organization: computed(() => state.organization),
    getToken() {
      if (typeof calls.getAccessToken !== "function") {
        return Promise.reject(
          new Error("@pontive/vue: getToken() needs an auth SDK with getAccessToken() (@pontive/oidc-client 1.17.1 or later)"),
        );
      }
      return calls.getAccessToken();
    },
    signOut(options) {
      if (typeof calls.signOut !== "function") {
        return Promise.reject(new Error("@pontive/vue: signOut() needs an auth SDK with signOut()"));
      }
      return calls.signOut(options);
    },
    signInWithRedirect(options) {
      if (typeof calls.signInWithRedirect !== "function") {
        return Promise.reject(
          new Error(
            "@pontive/vue: signInWithRedirect() needs an auth SDK with signInWithRedirect() (@pontive/oidc-client 1.17.5 or later)",
          ),
        );
      }
      return calls.signInWithRedirect(options);
    },
  };
}

/**
 * The last session change (`reason`: `signed-in`, `restored`, `refreshed`,
 * `organization-changed`, `signed-out`, `expired`), here or in another tab;
 * null before the first. Watch it to reload what depends on the organization.
 */
export function useSession(): ComputedRef<SessionChange | null> {
  const { state } = usePontive("useSession()");
  return computed(() => state.lastChange);
}

/** The SDK the provider was given, for the calls the widgets don't make. */
export function useSdk(): ProviderSdk {
  return usePontive("useSdk()").sdk;
}

/**
 * The account client the widgets use (the provider's `accountClient`, else
 * the default one it builds once the session has resolved), for the calls an
 * app makes beside them. Undefined until then.
 */
export function useAccountClient(): ComputedRef<AccountClient | undefined> {
  const { element, state } = usePontive("useAccountClient()");
  return computed(() => {
    // Read again whenever the session changes: the default client exists once it has resolved.
    void state.isLoaded;
    void state.isSignedIn;
    void state.lastChange;
    return (element.value as unknown as { effectiveAccountClient?: AccountClient } | null)?.effectiveAccountClient;
  });
}
