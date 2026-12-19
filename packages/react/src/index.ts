/**
 * `@pontive/react`: React components over the PontKit elements
 * (`pont-*`, from `@pontive/pontkit-core`, loaded from the CDN at the release
 * the platform decides).
 *
 * Generated: the element wrappers and their `on…` event props
 * (./elements.generated.ts, from core's custom-elements.json).
 * Hand-written: the props (./types.ts), `PontiveProvider`, the hooks and the control
 * components (./provider.ts).
 */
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

// For framework bindings that render the provider's props on the server
// themselves (@pontive/nextjs): the kit's files in the page's head.
export { preloadKit } from "./wrap";

export {
  PontiveProvider,
  useAuthState,
  useSession,
  useSdk,
  useAccessToken,
  useSignInWithRedirect,
  useAccountClient,
  SignedIn,
  SignedOut,
  AuthResolved,
  Authenticated,
} from "./provider";
export type {
  PontiveProviderProps,
  ControlProps,
  AuthenticatedProps,
  SignInWithRedirectOptions,
} from "./provider";

export type {
  PontEvent,
  ProviderApi,
  ProviderInputProps,
  ProviderSession,
  FlowWidgetProps,
  ConsentProps,
  AccountMenuProps,
  OrganizationSwitcherProps,
  AccountSettingsProps,
  MemberManagementProps,
  ApprovalsProps,
  ApprovalProps,
  CheckoutProps,
  BillingPortalProps,
  PricingTableProps,
  AccountClient,
  AccountMenuItem,
  ApprovalRequest,
  ApprovalSource,
  AuthState,
  BillingAccount,
  BillingContract,
  BillingLayout,
  BillingSubject,
  CheckoutPackageRequest,
  ProviderSdk,
  PublicPackage,
  SessionChange,
  WidgetClient,
} from "./types";
