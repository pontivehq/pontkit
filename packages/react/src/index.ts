import {
  AccountInfoProps,
  LayoutProps,
  LocationInfoProps,
  PersonalInfoProps,
  PreviewProps,
  ProviderProps,
  SignInProps,
  SignUpProps,
  UrlsInfoProps,
  AccountMenuProps,
  OrganizationSwitcherProps,
  OrganizationChangedDetail,
  AccountSettingsProps,
  MemberManagementProps,
} from "./types";
import { createElement, forwardRef, useMemo, useState } from "react";
import { ensureCoreSdkLoaded } from "@pontive/pontkit-loader";
import { wrap } from "./wrap";
import type { PontProvider } from "@pontive/pontkit-core";

// Re-exported for consumers. A host constructing the `env` object needs
// EnvConfig, and useAuthState returns AuthState — without these the only way to
// name either type is to install @pontive/pontkit-core, which is exactly what
// this package exists to avoid: core is fetched from the CDN at a release the
// platform picks, not installed and bundled by the app.
export type { EnvConfig, AuthState } from "@pontive/pontkit-core";

// The element wrappers, generated from core's custom-elements.json by
// tools/gen-wrappers. `npm run gen` rewrites it; `npm run gen -- --check`
// fails when it has drifted from the installed core.
export {
  Preview,
  Layout,
  Signin,
  Signup,
  AccountSettings,
  MemberManagement,
  AccountMenu,
  OrganizationSwitcher,
  AccountInfo,
  LocationInfo,
  UrlsInfo,
  PersonalInfo,
} from "./elements.generated";
import { ProviderElement } from "./elements.generated";
import { AuthStateProvider, useProviderAuthState } from "./auth";
import { useProviderPresence } from "./coexistence";
// The element classes, for typing only. `import type` matters: this package
// must never BUNDLE core — the loader fetches it from the CDN at a release the
// platform picks, so a value import here would ship a second, pinned copy.
import type { AuthService } from "@pontive/oidc-client";

/**
 * The loaded SDK, or undefined when there is no browser to have loaded it.
 *
 * `ensureCoreSdkLoaded()` returns early on a server, but returning is not the
 * same as making the next line safe: reading `window.__pontCoreSdk` after it
 * still throws. Optional chaining does not help — `?.` guards the property, not
 * the undeclared identifier it hangs off.
 */
/**
 * What this package uses off the loaded SDK.
 *
 * Deliberately NOT `Window["__pontCoreSdk"]`. @pontive/pontkit-core declares
 * that global as five modal helpers, which is narrower than what is actually
 * there — the loader assigns the whole core module plus a wrapped `Auth`.
 * Reading the declared type therefore loses `Auth`, and widening core's
 * declaration to describe an entire module is not worth the coupling. This
 * states what the bindings need and nothing else.
 */
type CoreSdk = {
  Auth?: AuthService;
  setLocales?: (locales: string) => void;
  openAccountSettingsModal?: () => void;
  closeAccountSettingsModal?: () => void;
  openMemberManagementModal?: () => void;
  closeMemberManagementModal?: () => void;
};

function coreSdk(): CoreSdk | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as { __pontCoreSdk?: CoreSdk }).__pontCoreSdk;
}

export async function openAccountSettingsModalAsync() {
  await ensureCoreSdkLoaded();
  coreSdk()?.openAccountSettingsModal?.();
}

export async function closeAccountSettingsModalAsync() {
  await ensureCoreSdkLoaded();
  coreSdk()?.closeAccountSettingsModal?.();
}

export async function opeMemberManagementModalAsync() {
  await ensureCoreSdkLoaded();
  coreSdk()?.openMemberManagementModal?.();
}

export async function closeMemberManagementModalAsync() {
  await ensureCoreSdkLoaded();
  coreSdk()?.closeMemberManagementModal?.();
}

export async function setLocales(locales: string) {
  await ensureCoreSdkLoaded();
  coreSdk()?.setLocales?.(locales);
}

export function useAuthProvider() {
  const sdk = coreSdk();

  // Silent on a server. The warning below is for a browser that asked too
  // early, which is actionable; on a server there is no SDK to wait for and the
  // message would fire on every render while describing nothing wrong.
  if (typeof window === "undefined") {
    return null;
  }

  if (!sdk?.Auth) {
    console.warn(
      "Auth is not loaded yet! Make sure loadWebComponents() has completed.",
    );
    return null;
  }

  return sdk.Auth;
}

/**
 * Configures the SDK, and publishes the session to React.
 *
 * The element half is unchanged — `env` still travels to `<pont-provider>` through
 * `wrap()`, and the widgets still read everything they need from its Lit
 * contexts. What is added is the second audience: `<SignedIn>` and
 * `<SignedOut>` are ordinary React components now, so they need the session as
 * React context rather than as a Lit context only custom elements can see.
 *
 * Both come from the same value. The provider dispatches `pont:auth-changed`
 * whenever it writes its auth state, and this listens on the element it just
 * rendered.
 */
export const Provider = forwardRef<PontProvider, ProviderProps>(
    ({ children, ...props }, forwardedRef) => {
    useProviderPresence("legacy");
    const [element, setElement] = useState<PontProvider | null>(null);
    const auth = useProviderAuthState(element, "pont-provider");
    const env = (props as ProviderProps).env ?? null;
    const contextValue = useMemo(() => ({ auth, env }), [auth, env]);

    // State rather than a ref, because the subscription has to re-run when the
    // element arrives and a ref mutation does not re-render.
    function captureRef(el: PontProvider | null) {
      setElement(el);

      if (typeof forwardedRef === "function") forwardedRef(el);
      else if (forwardedRef) forwardedRef.current = el;
    }

    return createElement(
      ProviderElement,
      { ...(props as ProviderProps), ref: captureRef },
      createElement(AuthStateProvider, { value: contextValue }, children),
    );
  },
);




/**
 * `<SignedIn>` and `<SignedOut>` are React components rather than wrappers over
 * `<pont-signed-in>` / `<pont-signed-out>`, which cached their children on connect
 * and re-rendered them inside a `<div>` of their own — DOM React believed it
 * still owned. See ./auth.ts. The elements remain for the web-components entry.
 */
export {
  Authenticated,
  AuthResolved,
  SignedIn,
  SignedOut,
  useAuthState,
  useEnvConfig,
} from "./auth";
export type { AuthenticatedProps, ControlProps } from "./auth";
