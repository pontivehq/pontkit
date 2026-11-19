/**
 * `@pontive/pontkit-react/pont2`: React components over the pont2 elements
 * (`pont2-*`), beside the legacy ones at the package root.
 *
 * Mount one provider per page: this `Pont2Provider` or the root's `Provider`,
 * never both (pontkit-core tracker W-15). At S7 pont2 is renamed `pont-` and
 * this subpath becomes the root (bindings 2.0.0).
 *
 * Generated: the element wrappers and their `on…` event props
 * (./elements.generated.ts, from core's pont2/custom-elements.json).
 * Hand-written: the props (./types.ts), `Pont2Provider`, the hooks and the
 * control components (./provider.ts).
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
} from "./elements.generated";
export type {
  ProviderElementEvents as Pont2ProviderEvents,
  SigninEvents,
  SignupEvents,
  InvitationEvents,
  ConsentEvents,
  AccountMenuEvents,
  OrganizationSwitcherEvents,
  AccountSettingsEvents,
  MemberManagementEvents,
  Pont2ProviderElement,
  Pont2SigninElement,
  Pont2SignupElement,
  Pont2InvitationElement,
  Pont2ConsentElement,
  Pont2AccountMenuElement,
  Pont2OrganizationSwitcherElement,
  Pont2AccountSettingsElement,
  Pont2MemberManagementElement,
} from "./elements.generated";

export {
  Pont2Provider,
  usePont2Auth,
  usePont2Session,
  usePont2Sdk,
  SignedIn,
  SignedOut,
  AuthResolved,
  Authenticated,
} from "./provider";
export type {
  Pont2ProviderProps,
  ControlProps,
  AuthenticatedProps,
} from "./provider";

export type {
  Pont2Event,
  ProviderInputProps,
  FlowWidgetProps,
  ConsentProps,
  AccountMenuProps,
  OrganizationSwitcherProps,
  AccountSettingsProps,
  MemberManagementProps,
  AccountClient,
  AccountMenuItem,
  AuthState,
  ProviderSdk,
  SessionChange,
  WidgetClient,
} from "./types";
