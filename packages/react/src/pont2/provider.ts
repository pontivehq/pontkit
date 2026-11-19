import React, {
  createContext,
  createElement,
  forwardRef,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { loadWebComponents } from "@pontive/pontkit-loader";
import { useProviderAuthState } from "../auth";
import { useProviderPresence } from "../coexistence";
import { ProviderElement } from "./elements.generated";
import type {
  Pont2ProviderElement,
  ProviderElementEvents,
} from "./elements.generated";
import type {
  AuthState,
  ProviderInputProps,
  ProviderSdk,
  SessionChange,
} from "./types";

/**
 * `<Pont2Provider>`: `<pont2-provider>` for React.
 *
 * What the element can't do for itself is get the SDK: pont2 never imports
 * `Auth`, it is injected (`provider.sdk = Auth`, pontkit-core
 * pont2/docs/kit/provider.md). This injects it, and turns the element's
 * `pont2-auth-changed` / `pont2-session-changed` into React context, the way
 * the legacy `<Provider>` turns `pont:auth-changed` into it.
 *
 * **Which `Auth`.** By default the one the loaded bundle carries
 * (`window.__pontCoreSdk.Auth`, which the loader wraps so calls made before
 * `configure()` wait for it). That is the SDK release the platform picked with
 * the elements, and the only copy on the page, so nothing here bundles a
 * second one. An app that installs `@pontive/oidc-client` itself can pass
 * `sdk={Auth}` instead; then the provider configures without waiting for the
 * CDN.
 */

export interface Pont2ProviderProps
  extends ProviderInputProps,
    ProviderElementEvents {
  children?: React.ReactNode;
  /** The auth SDK. Default: the loaded bundle's `Auth`. */
  sdk?: ProviderSdk;
}

const UNRESOLVED: AuthState = { isAuthenticated: false, resolved: false };

interface Pont2ContextValue {
  auth: AuthState;
  /** The last `pont2-session-changed`, or null before the first. */
  session: SessionChange | null;
  /** The SDK the provider was given (null until the bundle has loaded). */
  sdk: ProviderSdk | null;
  /** `<Authenticated>`'s default redirect target. */
  signinUrl: string | null;
}

/**
 * A context of its own, not the legacy one: the two providers must not be
 * mounted together (W-15), and at S7 this subpath becomes the root.
 * `undefined` means "no provider above", as in ../auth.ts.
 */
const Pont2Context = createContext<Pont2ContextValue | undefined>(undefined);

function usePont2Context(caller: string): Pont2ContextValue {
  const value = useContext(Pont2Context);

  if (value === undefined) {
    throw new Error(
      `${caller} was called outside <Pont2Provider>. Wrap your app in the ` +
        "Pont2Provider from @pontive/pontkit-react/pont2 (the legacy " +
        "<Provider> from the package root feeds a different context).",
    );
  }

  return value;
}

/** What the loader put on the window, as far as this file reads it. */
function loadedSdk(): ProviderSdk | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __pontCoreSdk?: { Auth?: ProviderSdk } })
    .__pontCoreSdk?.Auth;
}

/** The SDK to inject: the app's, else the bundle's once it has loaded. */
function useSdk(own: ProviderSdk | undefined): ProviderSdk | undefined {
  const [loaded, setLoaded] = useState<ProviderSdk | undefined>(undefined);

  useEffect(() => {
    if (own) return;

    let cancelled = false;

    function take() {
      if (cancelled) return;
      const sdk = loadedSdk();
      if (sdk) setLoaded(() => sdk);
      else
        console.error(
          "[pontive] <Pont2Provider>: the loaded @pontive/pontkit-core has no " +
            "`Auth`. Pass the SDK yourself: `sdk={Auth}` from @pontive/oidc-client.",
        );
    }

    if (loadedSdk()) take();
    else
      loadWebComponents()
        .then(take)
        .catch((err) => console.error(err));

    return () => {
      cancelled = true;
    };
  }, [own]);

  return own ?? loaded;
}

export const Pont2Provider = forwardRef<Pont2ProviderElement, Pont2ProviderProps>(
  ({ children, sdk: ownSdk, ...props }, forwardedRef) => {
    useProviderPresence("pont2");

    const [element, setElement] = useState<Pont2ProviderElement | null>(null);
    const sdk = useSdk(ownSdk);
    const auth = useProviderAuthState(
      element,
      "pont2-provider",
      "pont2-auth-changed",
    ) as AuthState;
    const session = useSessionChange(element);
    const signinUrl = props.signinUrl ?? null;

    const contextValue = useMemo<Pont2ContextValue>(
      () => ({ auth, session, sdk: sdk ?? null, signinUrl }),
      [auth, session, sdk, signinUrl],
    );

    // State rather than a ref: the subscriptions re-run when the element arrives.
    function captureRef(el: Pont2ProviderElement | null) {
      setElement(el);

      if (typeof forwardedRef === "function") forwardedRef(el);
      else if (forwardedRef) forwardedRef.current = el;
    }

    return createElement(
      ProviderElement,
      { ...props, ...(sdk ? { sdk } : {}), ref: captureRef },
      createElement(Pont2Context.Provider, { value: contextValue }, children),
    );
  },
);

Pont2Provider.displayName = "Pont2Provider";

/** The last `pont2-session-changed` the element announced. */
function useSessionChange(element: HTMLElement | null): SessionChange | null {
  const [session, setSession] = useState<SessionChange | null>(null);

  useEffect(() => {
    if (!element) return;

    function onChange(event: Event) {
      const detail = (event as CustomEvent<SessionChange>).detail;
      if (detail) setSession({ ...detail });
    }

    element.addEventListener("pont2-session-changed", onChange);
    return () => element.removeEventListener("pont2-session-changed", onChange);
  }, [element]);

  return session;
}

/**
 * The session as the nearest `<Pont2Provider>` knows it. `resolved` is false
 * until `restoreSession()` has come back; act on nothing before it.
 */
export function usePont2Auth(): AuthState {
  return usePont2Context("usePont2Auth").auth;
}

/**
 * The last session change (`reason`: `signed-in`, `restored`, `refreshed`,
 * `organization-changed`, `signed-out`, `expired`), here or in another tab.
 * Null before the first. Use it to reload what depends on the organization.
 */
export function usePont2Session(): SessionChange | null {
  return usePont2Context("usePont2Session").session;
}

/**
 * The SDK the provider injected, for the calls the widgets don't make
 * (`signOut()`, `getManagementToken()` …). Null until the bundle has loaded.
 */
export function usePont2Sdk(): ProviderSdk | null {
  return usePont2Context("usePont2Sdk").sdk;
}

export interface ControlProps {
  children?: React.ReactNode;
  /** Rendered until the session is known (default: nothing). */
  fallback?: React.ReactNode | null;
}

/**
 * Children for a signed-in user. A React component rather than a wrapper over
 * `<pont2-signed-in>`, which detaches its children: nodes React must keep
 * owning (provider.md: framework hosts branch on `pont2-auth-changed`).
 */
export function SignedIn({ children, fallback = null }: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = usePont2Auth();
  if (!resolved) return fallback;
  return isAuthenticated ? children : null;
}

/** Children for everyone else, once the session is known. */
export function SignedOut({ children, fallback = null }: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = usePont2Auth();
  if (!resolved) return fallback;
  return isAuthenticated ? null : children;
}

/** Children once the session is known; `fallback` until then. */
export function AuthResolved({ children, fallback = null }: ControlProps): React.ReactNode {
  return usePont2Auth().resolved ? children : fallback;
}

export interface AuthenticatedProps {
  children?: React.ReactNode;
  /** Rendered while the session is being resolved. */
  loading?: React.ReactNode;
  /** Where to send a signed-out visitor. Default: the provider's `signinUrl`. */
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
  const { auth, signinUrl } = usePont2Context("Authenticated");
  const redirected = useRef(false);
  const target = redirectUrl || signinUrl || undefined;

  useEffect(() => {
    if (!auth.resolved || auth.isAuthenticated || redirected.current) return;

    if (!target) {
      console.error(
        "[pontive] <Authenticated> has nobody to redirect to: pass " +
          "`redirectUrl`, or give the Pont2Provider a `signinUrl`.",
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
