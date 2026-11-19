import React, {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import type { AuthState, EnvConfig } from "@pontive/pontkit-core";

/**
 * The session, as React sees it.
 *
 * `<SignedIn>` and `<SignedOut>` used to be `<pont-signed-in>` and
 * `<pont-signed-out>`: custom elements that cached their child nodes on connect,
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
 * `pont-provider` publishes it on a Lit context, which nothing outside the custom
 * element tree can read, and `Auth` cannot answer instead: `resolved` means
 * "restoreSession() has come back", which is the provider's knowledge, not the
 * SDK's. So the provider also dispatches `pont:auth-changed`, and this file turns
 * that into React context.
 */

const UNRESOLVED: AuthState = { isAuthenticated: false, resolved: false };

interface PontKitContextValue {
  auth: AuthState;
  /**
   * Carried alongside the session because `<Authenticated>` needs it: its
   * default redirect target is `env.signinUrl`, which the element read from the
   * provider's Lit `envContext`. React has the same need and no way into that
   * context, and the Provider already holds `env` as a prop.
   */
  env: EnvConfig | null;
}

/**
 * `undefined` rather than a default value, so "no Provider above me" is a state
 * the hooks can tell apart from "not resolved yet". Defaulting to UNRESOLVED
 * would make a missing Provider look like a session that never resolves, and
 * every control component below it would render nothing forever without saying
 * why.
 */
const PontKitContext = createContext<PontKitContextValue | undefined>(
  undefined,
);

function usePontKitContext(caller: string): PontKitContextValue {
  const value = useContext(PontKitContext);

  if (value === undefined) {
    throw new Error(
      `${caller} was called outside <Provider>. Wrap your app in the Provider ` +
        "from @pontive/pontkit-react/react — the same component that " +
        "configures `env`.",
    );
  }

  return value;
}

/**
 * The current session state.
 *
 * Throws when there is no `<Provider>` above the caller, which is always a
 * wiring mistake rather than a state to handle.
 */
export function useAuthState(): AuthState {
  return usePontKitContext("useAuthState").auth;
}

/** The `env` the nearest `<Provider>` was configured with. */
export function useEnvConfig(): EnvConfig | null {
  return usePontKitContext("useEnvConfig").env;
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
  // `pont2-auth-changed` for `<pont2-provider>` (pontkit-core decision D10).
  eventName = "pont:auth-changed",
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

    element.addEventListener(eventName, onAuthChanged);

    function seed() {
      accept((element as unknown as { auth?: AuthState } | null)?.auth);
    }

    seed();
    void customElements.whenDefined(tagName).then(seed);

    return () => {
      cancelled = true;
      element.removeEventListener(eventName, onAuthChanged);
    };
  }, [element, tagName, eventName]);

  return auth;
}

export function AuthStateProvider({
  value,
  children,
}: {
  value: PontKitContextValue;
  children?: React.ReactNode;
}) {
  return createElement(PontKitContext.Provider, { value }, children);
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

/**
 * Renders its children once the session is known, and a placeholder until then.
 *
 * This replaces `<pont-auth-state>`, whose real job was pruning: it removed
 * whichever of `<pont-signed-in>` / `<pont-signed-out>` did not apply, permanently,
 * with `querySelectorAll(...).forEach(el => el.remove())`. Those tags are React
 * components now and never reach the DOM, so the search finds nothing — the
 * element still runs, and quietly does nothing at all.
 *
 * What is left is the half that was always worth having: one placeholder for a
 * group, instead of a `fallback` on every child. `<SignedIn>` and `<SignedOut>`
 * each gate on `resolved` themselves, so this is only about what fills the space
 * while the answer is in flight.
 *
 * Named for the flag it gates on rather than inheriting the element's name,
 * which described a state rather than a behaviour — and which collided with the
 * `AuthState` type.
 */
export function AuthResolved({
  children,
  fallback = null,
}: ControlProps): React.ReactNode {
  const { resolved } = useAuthState();

  return resolved ? children : fallback;
}

export interface AuthenticatedProps {
  children?: React.ReactNode;
  /**
   * Rendered while the session is being resolved.
   *
   * The element spelled this `slot="loading"` and partitioned the children on
   * capture, because it stayed in the light DOM and so had no real `<slot>` to
   * use. A prop says the same thing without the machinery.
   */
  loading?: React.ReactNode;
  /** Where to send an unauthenticated visitor. Defaults to `env.signinUrl`. */
  redirectUrl?: string;
  /**
   * Hand the navigation to the host's router instead of loading a new document.
   *
   * The default is a full page load, which is what the element did. In a single
   * page application that throws away the router's state and everything else in
   * memory, so a host with a router should pass its own navigate here —
   * `(url) => navigate(url)` for React Router, `router.push` for Next.
   */
  onRedirect?: (url: string) => void;
}

/**
 * Renders its children only for a signed-in visitor, and sends everyone else to
 * the sign-in page.
 *
 * The redirect runs in an effect, which is the substantive change from the
 * element this replaces. That one assigned `window.location.href` from inside
 * `render()` — a side effect in a method the framework may call whenever it
 * likes, and which React would call twice in StrictMode. An effect fires once,
 * after the commit, on a transition that actually happened.
 */
export function Authenticated({
  children,
  loading = null,
  redirectUrl,
  onRedirect,
}: AuthenticatedProps): React.ReactNode {
  const { auth, env } = usePontKitContext("Authenticated");
  const redirected = useRef(false);

  const target = redirectUrl || env?.signinUrl;

  useEffect(() => {
    // Never on the interim answer. On a fresh page an app using HttpOnly cookie
    // delivery holds no session locally, so `isAuthenticated` is false for a
    // signed-in user right up until the cookie has been tried — redirecting on
    // that sends every reload and every post-sign-in return to the sign-in page.
    if (!auth.resolved || auth.isAuthenticated) return;

    // A redirect is not idempotent, and a re-render before the browser has
    // navigated would otherwise fire it again.
    if (redirected.current) return;

    if (!target) {
      console.error(
        "[pontive] <Authenticated> has nobody to redirect to: pass " +
          "`redirectUrl`, or give the Provider an `env.signinUrl`.",
      );
      return;
    }

    redirected.current = true;

    if (onRedirect) onRedirect(target);
    else window.location.href = target;
  }, [auth.resolved, auth.isAuthenticated, target, onRedirect]);

  if (!auth.resolved) return loading;

  // Nothing for the visitor being redirected. The navigation is in flight and
  // this content is not theirs to see.
  return auth.isAuthenticated ? children : null;
}
