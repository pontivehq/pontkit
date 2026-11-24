/**
 * `@pontive/pontkit-react`: React components over the PontKit elements
 * (`pont-*`, from `@pontive/pontkit-core`, loaded from the CDN at the release
 * the platform decides).
 *
 * Generated: the element wrappers and their `on…` event props
 * (./elements.generated.ts, from core's custom-elements.json).
 * Hand-written: the props (./types.ts), `Provider`, the hooks and the control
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
  Checkout,
  BillingPortal,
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
  CheckoutEvents,
  BillingPortalEvents,
  PontProviderElement,
  PontSigninElement,
  PontSignupElement,
  PontInvitationElement,
  PontConsentElement,
  PontAccountMenuElement,
  PontOrganizationSwitcherElement,
  PontAccountSettingsElement,
  PontMemberManagementElement,
  PontCheckoutElement,
  PontBillingPortalElement,
} from "./elements.generated";

export {
  Provider,
  useAuthState,
  useSession,
  useSdk,
  useAccountClient,
  SignedIn,
  SignedOut,
  AuthResolved,
  Authenticated,
} from "./provider";
export type {
  ProviderProps,
  ControlProps,
  AuthenticatedProps,
} from "./provider";

export type {
  PontEvent,
  ProviderInputProps,
  FlowWidgetProps,
  ConsentProps,
  AccountMenuProps,
  OrganizationSwitcherProps,
  AccountSettingsProps,
  MemberManagementProps,
  CheckoutProps,
  BillingPortalProps,
  AccountClient,
  AccountMenuItem,
  AuthState,
  BillingAccount,
  BillingContract,
  BillingSubject,
  CheckoutPackageRequest,
  ProviderSdk,
  SessionChange,
  WidgetClient,
} from "./types";
