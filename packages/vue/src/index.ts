/**
 * `@pontive/vue`: Pontive for Vue 3.
 *
 * ```ts
 * // main.ts
 * app.use(createPontive({ domain: "/__pontive", appId: import.meta.env.PONTIVE_CLIENT_ID }));
 * app.use(router);
 * ```
 *
 * ```vue
 * <!-- App.vue -->
 * <PontiveProvider>
 *   <RouterView />
 * </PontiveProvider>
 * ```
 *
 * Then `useAuth()` in any component, `requireAuth()` on the routes that need
 * a signed-in user, `<SignedIn>` / `<SignedOut>`, and a component for each
 * widget (`<Signin />`, `<AccountMenu />` …), which loads from Pontive's CDN
 * at the release the platform decides.
 */
import { PONT_PREFIX } from "./elements.generated";

export {
  createPontive,
  useAuth,
  useSession,
  useSdk,
  useAccountClient,
  PONTIVE_KEY,
} from "./pontive";
export type {
  PontiveOptions,
  PontiveAuthState,
  PontiveContext,
  UseAuthReturn,
  SignInWithRedirectOptions,
  User,
  Organization,
} from "./pontive";

export { PontiveProvider } from "./provider";
export { SignedIn, SignedOut, AuthResolved } from "./control";
export { requireAuth } from "./router";
export type { RequireAuthOptions, SigninRedirect } from "./router";

export {
  Signin,
  Signup,
  Invitation,
  Consent,
  AccountMenu,
  OrganizationSwitcher,
  AccountSettings,
  MemberManagement,
  Approvals,
  Approval,
  Checkout,
  BillingPortal,
  PricingTable,
  PONT_ELEMENTS,
  PONT_PREFIX,
} from "./elements.generated";
export type {
  ProviderElementEvents as ProviderEvents,
  SigninEvents,
  SignupEvents,
  InvitationEvents,
  ConsentEvents,
  AccountMenuEvents,
  OrganizationSwitcherEvents,
  AccountSettingsEvents,
  MemberManagementEvents,
  ApprovalsEvents,
  ApprovalEvents,
  CheckoutEvents,
  BillingPortalEvents,
  PricingTableEvents,
  PontProviderElement,
  PontSigninElement,
  PontSignupElement,
  PontInvitationElement,
  PontConsentElement,
  PontAccountMenuElement,
  PontOrganizationSwitcherElement,
  PontAccountSettingsElement,
  PontMemberManagementElement,
  PontApprovalsElement,
  PontApprovalElement,
  PontCheckoutElement,
  PontBillingPortalElement,
  PontPricingTableElement,
} from "./elements.generated";

export type { PontComponent, PontSlots } from "./wrap";
export type * from "./types";

/**
 * True for every PontKit tag (`pont-*`), for an app that writes the elements
 * in its templates itself rather than using the components:
 *
 *     vue({ template: { compilerOptions: { isCustomElement: isPontElement } } })
 */
export function isPontElement(tag: string): boolean {
  return tag.startsWith(PONT_PREFIX);
}
