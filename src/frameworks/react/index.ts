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
  NavUserProps,
  AccountSettingsProps,
  MemberManagementProps,
} from "@/types";
import { createElement, forwardRef, useMemo, useState } from "react";
import { ensureCoreSdkLoaded, wrap } from "@/utils";
import { AuthStateProvider, useProviderAuthState } from "./auth";
import {
  SbProvider,
  SbPreview,
  SbLayout,
  SbAccountSettings,
  SbSignUp,
  SbSignIn,
  SbAccountInfo,
  SbLocationInfo,
  SbUrlsInfo,
  SbPersonalInfo,
  SbNavUser,
  SbMemberManagement,
} from "@/virtual-web-components";

/**
 * The loaded SDK, or undefined when there is no browser to have loaded it.
 *
 * `ensureCoreSdkLoaded()` returns early on a server, but returning is not the
 * same as making the next line safe: reading `window.__saasbaseCoreSdk` after it
 * still throws. Optional chaining does not help — `?.` guards the property, not
 * the undeclared identifier it hangs off.
 */
function coreSdk(): Window["__saasbaseCoreSdk"] | undefined {
  return typeof window === "undefined" ? undefined : window.__saasbaseCoreSdk;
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

const ProviderElement = wrap<SbProvider, ProviderProps>(
  "sb-provider",
  SbProvider,
);

/**
 * Configures the SDK, and publishes the session to React.
 *
 * The element half is unchanged — `env` still travels to `<sb-provider>` through
 * `wrap()`, and the widgets still read everything they need from its Lit
 * contexts. What is added is the second audience: `<SignedIn>` and
 * `<SignedOut>` are ordinary React components now, so they need the session as
 * React context rather than as a Lit context only custom elements can see.
 *
 * Both come from the same value. The provider dispatches `sb:auth-changed`
 * whenever it writes its auth state, and this listens on the element it just
 * rendered.
 */
export const Provider = forwardRef<SbProvider, ProviderProps>(
    ({ children, ...props }, forwardedRef) => {
    const [element, setElement] = useState<SbProvider | null>(null);
    const auth = useProviderAuthState(element, "sb-provider");
    const env = (props as ProviderProps).env ?? null;
    const contextValue = useMemo(() => ({ auth, env }), [auth, env]);

    // State rather than a ref, because the subscription has to re-run when the
    // element arrives and a ref mutation does not re-render.
    function captureRef(el: SbProvider | null) {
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

export const Preview = wrap<SbPreview, PreviewProps>("sb-preview", SbPreview);
export const Layout = wrap<SbLayout, LayoutProps>("sb-layout", SbLayout);
export const Signin = wrap<SbSignIn, SignInProps>("sb-signin", SbSignIn);
export const Signup = wrap<SbSignUp, SignUpProps>("sb-signup", SbSignUp);
export const AccountSettings = wrap<SbAccountSettings, AccountSettingsProps>(
  "sb-account-settings",
  SbAccountSettings,
);

export const MemberManagement = wrap<SbMemberManagement, MemberManagementProps>(
  "sb-member-management",
  SbAccountSettings,
);

export const NavUser = wrap<SbNavUser, NavUserProps>("sb-nav-user", SbNavUser);
export const AccountInfo = wrap<SbAccountInfo, AccountInfoProps>(
  "sb-account-info",
  SbAccountInfo,
);
export const LocationInfo = wrap<SbLocationInfo, LocationInfoProps>(
  "sb-location-info",
  SbLocationInfo,
);
export const UrlsInfo = wrap<SbUrlsInfo, UrlsInfoProps>(
  "sb-urls-info",
  SbUrlsInfo,
);
export const PersonalInfo = wrap<SbPersonalInfo, PersonalInfoProps>(
  "sb-personal-info",
  SbPersonalInfo,
);

/**
 * `<SignedIn>` and `<SignedOut>` are React components rather than wrappers over
 * `<sb-signed-in>` / `<sb-signed-out>`, which cached their children on connect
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
