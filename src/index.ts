// src/index.ts
import { wrap } from "./created-wrap";
import { loadWebComponents } from "./load-web-components";

// trigger CDN load immediately when the package is imported
loadWebComponents().catch((err) =>
  console.error("Failed to load SaaSBase web components:", err)
);

export function useAuthProvider() {
  if (!window.__saasbaseCoreSdk?.Auth) {
    console.warn(
      "Auth is not loaded yet! Make sure loadWebComponents() has completed."
    );
    return null;
  }
  return window.__saasbaseCoreSdk.Auth;
}

import {
  SbProvider,
  SignedIn as SignedInComp,
  SignedOut as SignedOutComp,
  PreviewComponent,
  SaasBaseLayout,
  SbUserProfile,
  SbAuthenticated,
  SbSignUp,
  SbSignIn,
  SbAccountInfo,
  SbLocationInfo,
  SbUrlsInfo,
  SbPersonalInfo,
} from "./virtual-web-components";

export const Provider = wrap("sb-provider", SbProvider);
export const Preview = wrap("sb-preview", PreviewComponent);
export const Layout = wrap("sb-layout", SaasBaseLayout);
export const Signin = wrap("sb-signin", SbSignIn);
export const Signup = wrap("sb-signup", SbSignUp);
export const SignedIn = wrap("sb-signed-in", SignedInComp);
export const SignedOut = wrap("sb-signed-out", SignedOutComp);
export const Authenticated = wrap("sb-authenticated", SbAuthenticated);
export const UserProfile = wrap("sb-user-profile", SbUserProfile);
export const AccountInfo = wrap("sb-account-info", SbAccountInfo);
export const LocationInfo = wrap("sb-location-info", SbLocationInfo);
export const UrlsInfo = wrap("sb-urls-info", SbUrlsInfo);
export const PersonalInfo = wrap("sb-personal-info", SbPersonalInfo);
export { loadWebComponents };
