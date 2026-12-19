import React, {
  createContext,
  createElement,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Auth, DEFAULT_SIGNIN_URL, DEFAULT_SIGNUP_URL } from "@pontive/oidc-client";
import { ProviderElement } from "./elements.generated";
import type {
  PontProviderElement,
  ProviderElementEvents,
} from "./elements.generated";
import type {
  AccountClient,
  AuthState,
  ProviderInputProps,
  ProviderSdk,
  SessionChange,
} from "./types";

/**
 * `<PontiveProvider>`: `<pont-provider>` for React.
 *
 * What the element can't do for itself is get the SDK: core never imports the
 * auth client, it is injected (`provider.sdk = Auth`, pontkit-core
 * docs/kit/provider.md). This injects it, and turns the element's
 * `pont-auth-changed` / `pont-session-changed` into React context.
 *
 * **Which `Auth`.** `@pontive/oidc-client`'s, a dependency of this package, so
 * the app bundles exactly one copy (shared with the app's own, when it imports
 * the same package). An app with another client passes `sdk` instead. `Auth`
 * is a singleton whose constructor touches nothing, so importing it on a
 * server is safe; the element only calls it in the browser.
 */

export interface PontiveProviderProps
  extends ProviderInputProps,
    ProviderElementEvents {
  children?: React.ReactNode;
  /** The auth SDK. Default: `Auth` from `@pontive/oidc-client`. */
  sdk?: ProviderSdk;
}

const UNRESOLVED: AuthState = { isAuthenticated: false, resolved: false };

interface PontContextValue {
  auth: AuthState;
  /** The last `pont-session-changed`, or null before the first. */
  session: SessionChange | null;
  /** The SDK the provider injected. */
  sdk: ProviderSdk;
  /** `<Authenticated>`'s default redirect target: the provider's `signinUrl`, else `/login`. */
  signinUrl: string;
  /** The `<pont-provider>` element, once mounted. */
  element: PontProviderElement | null;
}

/** `undefined` means "no provider above", which the hooks report. */
const PontContext = createContext<PontContextValue | undefined>(undefined);

function usePontContext(caller: string): PontContextValue {
  const value = useContext(PontContext);

  if (value === undefined) {
    throw new Error(
      `${caller} was called outside <PontiveProvider>. Wrap your app in the ` +
        "PontiveProvider from @pontive/react (or @pontive/nextjs).",
    );
  }

  return value;
}

export const PontiveProvider = forwardRef<PontProviderElement, PontiveProviderProps>(
  ({ children, sdk: ownSdk, ...props }, forwardedRef) => {
    const [element, setElement] = useState<PontProviderElement | null>(null);
    const sdk = ownSdk ?? (Auth as unknown as ProviderSdk);
    const auth = useProviderAuthState(element);
    const session = useSessionChange(element);
    // The SDK's default sign-in page when the app names none (oidc-client).
    const signinUrl = props.signinUrl || DEFAULT_SIGNIN_URL;

    const contextValue = useMemo<PontContextValue>(
      () => ({ auth, session, sdk, signinUrl, element }),
      [auth, session, sdk, signinUrl, element],
    );

    // State rather than a ref: the subscriptions re-run when the element arrives.
    function captureRef(el: PontProviderElement | null) {
      setElement(el);

      if (typeof forwardedRef === "function") forwardedRef(el);
      else if (forwardedRef) forwardedRef.current = el;
    }

    // Both pages named, so the element knows them too: it sends a user signed
    // in on either on to the app, and gives the SDK the same two.
    return createElement(
      ProviderElement,
      { ...props, signinUrl, signupUrl: props.signupUrl || DEFAULT_SIGNUP_URL, sdk, ref: captureRef },
      createElement(PontContext.Provider, { value: contextValue }, children),
    );
  },
);

PontiveProvider.displayName = "PontiveProvider";

/**
 * Tracks the session by listening to the provider element.
 *
 * Subscribing is not enough on its own: the provider resolves after a network
 * round trip, but nothing guarantees that happens after this listener is
 * attached (a PontiveProvider mounted into a running app has missed the event). So
 * the element's own `auth` is read as a seed, both immediately and once the
 * definition has arrived, since before the upgrade there is nothing to read.
 */
function useProviderAuthState(element: HTMLElement | null): AuthState {
  const [auth, setAuth] = useState<AuthState>(UNRESOLVED);

  useEffect(() => {
    if (!element) return;

    let cancelled = false;

    function accept(next: AuthState | undefined) {
      if (cancelled || !next) return;

      setAuth((current) =>
        current.isAuthenticated === next.isAuthenticated &&
        current.resolved === next.resolved
          ? current
          : { isAuthenticated: !!next.isAuthenticated, resolved: !!next.resolved },
      );
    }

    function onAuthChanged(event: Event) {
      accept((event as CustomEvent<AuthState>).detail);
    }

    function seed() {
      accept((element as unknown as { auth?: AuthState } | null)?.auth);
    }

    element.addEventListener("pont-auth-changed", onAuthChanged);
    seed();
    void customElements.whenDefined("pont-provider").then(seed);

    return () => {
      cancelled = true;
      element.removeEventListener("pont-auth-changed", onAuthChanged);
    };
  }, [element]);

  return auth;
}

/** The last `pont-session-changed` the element announced. */
function useSessionChange(element: HTMLElement | null): SessionChange | null {
  const [session, setSession] = useState<SessionChange | null>(null);

  useEffect(() => {
    if (!element) return;

    function onChange(event: Event) {
      const detail = (event as CustomEvent<SessionChange>).detail;
      if (detail) setSession({ ...detail });
    }

    element.addEventListener("pont-session-changed", onChange);
    return () => element.removeEventListener("pont-session-changed", onChange);
  }, [element]);

  return session;
}

/**
 * The session as the nearest `<PontiveProvider>` knows it. `resolved` is false until
 * `restoreSession()` has come back; act on nothing before it.
 */
export function useAuthState(): AuthState {
  return usePontContext("useAuthState").auth;
}

/**
 * The last session change (`reason`: `signed-in`, `restored`, `refreshed`,
 * `organization-changed`, `signed-out`, `expired`), here or in another tab.
 * Null before the first. Use it to reload what depends on the organization.
 */
export function useSession(): SessionChange | null {
  return usePontContext("useSession").session;
}

/**
 * The SDK the provider injected, for the calls the widgets don't make
 * (`signOut()`, `getManagementToken()` …).
 */
export function useSdk(): ProviderSdk {
  return usePontContext("useSdk").sdk;
}

/**
 * A function that gives a current access token to call your API with, the
 * session's own, refreshed first when it is due; with the provider's `api`,
 * addressed to that API (pontive-spec 61 §7.2):
 *
 * ```tsx
 * const getAccessToken = useAccessToken();
 * const res = await fetch("/api/orders", {
 *   headers: { Authorization: `Bearer ${await getAccessToken()}` },
 * });
 * ```
 *
 * It rejects when no one is signed in. Browser mode only: in server mode the
 * app's server holds the session and calls its API itself.
 */
export function useAccessToken(): () => Promise<string> {
  const { sdk } = usePontContext("useAccessToken");

  return useCallback(() => {
    const own = (sdk as { getAccessToken?: () => Promise<string> }).getAccessToken;
    if (typeof own !== "function") {
      return Promise.reject(
        new Error("@pontive/react: useAccessToken() needs an auth SDK with getAccessToken() (@pontive/oidc-client 1.17.1 or later)"),
      );
    }
    return own.call(sdk);
  }, [sdk]);
}

/** `useSignInWithRedirect()`'s options: `@pontive/oidc-client`'s `RedirectSignInOptions`. */
export interface SignInWithRedirectOptions {
  /** Where the app goes once signed in: a path on this origin. Defaults to the page that started the sign-in. */
  returnTo?: string;
  /** The user's email address or login ID, filled in on the hosted page. */
  loginHint?: string;
  /** The organization to sign in to. */
  organizationId?: string;
  /** `login` asks for the user's credentials again; `create` opens sign-up. */
  prompt?: "login" | "create";
  /** The scope to ask for. Defaults to the provider's, with the API's scopes. */
  scope?: string | string[];
}

/**
 * A function that sends the user to the instance's hosted sign-in page and
 * back, for a public app (pontive-spec 06 W6): the authorization code flow
 * with PKCE, finished by the provider when the hosted page sends the browser
 * back to the app's root (or the provider's `redirectUri`), then on to
 * `returnTo`:
 *
 * ```tsx
 * const signInWithRedirect = useSignInWithRedirect();
 * <button onClick={() => signInWithRedirect({ returnTo: "/account" })}>Sign in</button>
 * ```
 *
 * Browser mode only: in server mode, link to the app server's login route.
 */
export function useSignInWithRedirect(): (options?: SignInWithRedirectOptions) => Promise<void> {
  const { sdk } = usePontContext("useSignInWithRedirect");

  return useCallback(
    (options?: SignInWithRedirectOptions) => {
      const own = (sdk as { signInWithRedirect?: (o?: SignInWithRedirectOptions) => Promise<void> }).signInWithRedirect;
      if (typeof own !== "function") {
        return Promise.reject(
          new Error(
            "@pontive/react: useSignInWithRedirect() needs an auth SDK with signInWithRedirect() (@pontive/oidc-client 1.17.5 or later)",
          ),
        );
      }
      return own.call(sdk, options);
    },
    [sdk],
  );
}

/**
 * The account client the widgets use (the provider's `accountClient`, else the
 * default one it builds from the SDK and `apiBaseUrl`), for the calls an app
 * makes beside them: `listBillingAccounts()` and `listMyContracts()` to choose
 * between `<Checkout>` and `<BillingPortal>`, for example. Undefined until the
 * provider has configured the SDK; read again on every auth and session change,
 * since the default client exists once the session has resolved.
 */
export function useAccountClient(): AccountClient | undefined {
  const { element, auth, session } = usePontContext("useAccountClient");
  const [client, setClient] = useState<AccountClient | undefined>(undefined);

  useEffect(() => {
    if (!element) return;

    let cancelled = false;

    function read() {
      if (cancelled) return;
      const next = (element as unknown as { effectiveAccountClient?: AccountClient } | null)
        ?.effectiveAccountClient;
      setClient((current) => (current === next ? current : next));
    }

    read();
    void customElements.whenDefined("pont-provider").then(read);

    return () => {
      cancelled = true;
    };
  }, [element, auth, session]);

  return client;
}

export interface ControlProps {
  children?: React.ReactNode;
  /** Rendered until the session is known (default: nothing). */
  fallback?: React.ReactNode | null;
}

/**
 * Children for a signed-in user. A React component rather than a wrapper over
 * `<pont-signed-in>`, which detaches its children: nodes React must keep
 * owning (provider.md: framework hosts branch on `pont-auth-changed`).
 */
export function SignedIn({ children, fallback = null }: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = useAuthState();
  if (!resolved) return fallback;
  return isAuthenticated ? children : null;
}

/** Children for everyone else, once the session is known. */
export function SignedOut({ children, fallback = null }: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = useAuthState();
  if (!resolved) return fallback;
  return isAuthenticated ? null : children;
}

/** Children once the session is known; `fallback` until then. */
export function AuthResolved({ children, fallback = null }: ControlProps): React.ReactNode {
  return useAuthState().resolved ? children : fallback;
}

export interface AuthenticatedProps {
  children?: React.ReactNode;
  /** Rendered while the session is being resolved. */
  loading?: React.ReactNode;
  /** Where to send a signed-out visitor. Default: the provider's `signinUrl`, else `/login`. */
  redirectUrl?: string;
  /** Navigate with the app's router (`router.push`) instead of a page load. */
  onRedirect?: (url: string) => void;
}

/**
 * Children for a signed-in user; everyone else is sent to the sign-in page,
 * once the session has resolved (never on the interim "signed out").
 */
export function Authenticated({
  children,
  loading = null,
  redirectUrl,
  onRedirect,
}: AuthenticatedProps): React.ReactNode {
  const { auth, signinUrl } = usePontContext("Authenticated");
  const redirected = useRef(false);
  const target = redirectUrl || signinUrl || undefined;

  useEffect(() => {
    if (!auth.resolved || auth.isAuthenticated || redirected.current) return;

    if (!target) {
      console.error(
        "[pontive] <Authenticated> has nobody to redirect to: pass " +
          "`redirectUrl`, or give the PontiveProvider a `signinUrl`.",
      );
      return;
    }

    redirected.current = true;

    if (onRedirect) onRedirect(target);
    else window.location.href = target;
  }, [auth.resolved, auth.isAuthenticated, target, onRedirect]);

  if (!auth.resolved) return loading;

  return auth.isAuthenticated ? children : null;
}
