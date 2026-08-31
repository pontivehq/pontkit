import React, {
  createContext,
  createElement,
  useContext,
  useEffect,
  useState,
} from "react";
import type { AuthState } from "@/types";

/**
 * The session, as React sees it.
 *
 * `<SignedIn>` and `<SignedOut>` used to be `<sb-signed-in>` and
 * `<sb-signed-out>`: custom elements that cached their child nodes on connect,
 * removed them, and re-rendered them inside a `<div>` of their own once the
 * session resolved. React went on believing those children were where it had
 * put them. Static children survived it; a child React later wanted to update
 * or remove was one it could no longer find — the same defect as the
 * `insertBefore` crash in `wrap()`, one level down.
 *
 * A control component has no business owning DOM at all. It is a question about
 * the session and a branch on the answer, so here it is a hook and a
 * conditional, and React keeps every node.
 *
 * The one thing that needs building is a way for React to see the session.
 * `sb-provider` publishes it on a Lit context, which nothing outside the custom
 * element tree can read, and `Auth` cannot answer instead: `resolved` means
 * "restoreSession() has come back", which is the provider's knowledge, not the
 * SDK's. So the provider also dispatches `sb:auth-changed`, and this file turns
 * that into React context.
 */

const UNRESOLVED: AuthState = { isAuthenticated: false, resolved: false };

/**
 * `undefined` rather than UNRESOLVED, so "no Provider above me" is a state the
 * hook can tell apart from "not resolved yet". Defaulting to UNRESOLVED would
 * make a missing Provider look like a session that never resolves, and every
 * control component below it would render nothing forever without saying why.
 */
const AuthContext = createContext<AuthState | undefined>(undefined);

/**
 * The current session state.
 *
 * Throws when there is no `<Provider>` above the caller, which is always a
 * wiring mistake rather than a state to handle.
 */
export function useAuthState(): AuthState {
  const auth = useContext(AuthContext);

  if (auth === undefined) {
    throw new Error(
      "useAuthState was called outside <Provider>. Wrap your app in the " +
        "Provider from @saasbase-io/elements/react — the same component that " +
        "configures `env`.",
    );
  }

  return auth;
}

/**
 * Tracks the session by listening to the provider element.
 *
 * Subscribing is not enough on its own: the provider resolves after a network
 * round trip, but nothing guarantees that happens *after* this listener is
 * attached — a Provider mounted into an application that is already running has
 * missed the event entirely. So the element's own `auth` property is read as a
 * seed, both immediately and once the definition has arrived, since before the
 * upgrade there is no property to read.
 */
export function useProviderAuthState(
  element: HTMLElement | null,
  tagName: string,
): AuthState {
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

    element.addEventListener("sb:auth-changed", onAuthChanged);

    function seed() {
      accept((element as unknown as { auth?: AuthState } | null)?.auth);
    }

    seed();
    void customElements.whenDefined(tagName).then(seed);

    return () => {
      cancelled = true;
      element.removeEventListener("sb:auth-changed", onAuthChanged);
    };
  }, [element, tagName]);

  return auth;
}

export function AuthStateProvider({
  value,
  children,
}: {
  value: AuthState;
  children?: React.ReactNode;
}) {
  return createElement(AuthContext.Provider, { value }, children);
}

export interface ControlProps {
  children?: React.ReactNode;
  /**
   * What to render while the session is still being resolved.
   *
   * Both components render nothing during that window by default, because the
   * interim answer is "signed out" and showing the signed-out branch to a
   * signed-in user is the flash this is here to avoid.
   */
  fallback?: React.ReactNode | null;
}

export function SignedIn({
  children,
  fallback = null,
}: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = useAuthState();

  if (!resolved) return fallback;

  return isAuthenticated ? children : null;
}

export function SignedOut({
  children,
  fallback = null,
}: ControlProps): React.ReactNode {
  const { isAuthenticated, resolved } = useAuthState();

  if (!resolved) return fallback;

  return isAuthenticated ? null : children;
}
