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

export async function openAccountSettingsModalAsync() {
  await ensureCoreSdkLoaded();
  window.__saasbaseCoreSdk?.openAccountSettingsModal?.();
}

export async function closeAccountSettingsModalAsync() {
  await ensureCoreSdkLoaded();
  window.__saasbaseCoreSdk?.closeAccountSettingsModal?.();
}

export async function opeMemberManagementModalAsync() {
  await ensureCoreSdkLoaded();
  window.__saasbaseCoreSdk?.openMemberManagementModal?.();
}

export async function closeMemberManagementModalAsync() {
  await ensureCoreSdkLoaded();
  window.__saasbaseCoreSdk?.closeMemberManagementModal?.();
}

export async function setLocales(locales: string[]) {
  await ensureCoreSdkLoaded();
  window.__saasbaseCoreSdk?.setLocales?.(locales);
}

export function useAuthProvider() {
  if (!window.__saasbaseCoreSdk?.Auth) {
    console.warn(
      "Auth is not loaded yet! Make sure loadWebComponents() has completed.",
    );
    return null;
  }
  return window.__saasbaseCoreSdk.Auth;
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
