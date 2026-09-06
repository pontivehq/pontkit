import { default as React } from 'react';
import { AuthState, EnvConfig } from '@pontive/pontkit-core';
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
 * The current session state.
 *
 * Throws when there is no `<Provider>` above the caller, which is always a
 * wiring mistake rather than a state to handle.
 */
export declare function useAuthState(): AuthState;
/** The `env` the nearest `<Provider>` was configured with. */
export declare function useEnvConfig(): EnvConfig | null;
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
export declare function useProviderAuthState(element: HTMLElement | null, tagName: string): AuthState;
export declare function AuthStateProvider({ value, children, }: {
    value: PontKitContextValue;
    children?: React.ReactNode;
}): React.FunctionComponentElement<React.ProviderProps<PontKitContextValue | undefined>>;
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
export declare function SignedIn({ children, fallback, }: ControlProps): React.ReactNode;
export declare function SignedOut({ children, fallback, }: ControlProps): React.ReactNode;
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
export declare function AuthResolved({ children, fallback, }: ControlProps): React.ReactNode;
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
export declare function Authenticated({ children, loading, redirectUrl, onRedirect, }: AuthenticatedProps): React.ReactNode;
export {};
