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
import { ensureCoreSdkLoaded, sdkReadyPromise, wrap } from "@/utils";
import {
  SbProvider,
  SbSignedIn,
  SbSignedOut,
  SbPreview,
  SbLayout,
  SbAccountSettings,
  SbAuthenticated,
  SbSignUp,
  SbSignIn,
  SbAccountInfo,
  SbLocationInfo,
  SbUrlsInfo,
  SbPersonalInfo,
  SbAuthState,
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

export const Provider = wrap<SbProvider, ProviderProps>(
  "sb-provider",
  SbProvider,
);
export const Preview = wrap<SbPreview, PreviewProps>("sb-preview", SbPreview);
export const Layout = wrap<SbLayout, LayoutProps>("sb-layout", SbLayout);
export const Signin = wrap<SbSignIn, SignInProps>("sb-signin", SbSignIn);
export const Signup = wrap<SbSignUp, SignUpProps>("sb-signup", SbSignUp);
export const SignedIn = wrap<SbSignedIn>("sb-signed-in", SbSignedIn);
export const SignedOut = wrap<SbSignedOut>("sb-signed-out", SbSignedOut);
export const AuthState = wrap<SbAuthState>("sb-auth-state", SbAuthState);
export const Authenticated = wrap<SbAuthenticated>(
  "sb-authenticated",
  SbAuthenticated,
);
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
