/**
 * Which of core's elements the bindings expose, and under what name.
 *
 * Deliberately hand-written: core registers well over a hundred elements and a
 * binding wraps the handful an application mounts (the provider, the flow
 * widgets, consent and the account widgets). Not the `pont-prim-*` primitives,
 * and not the catalog elements a render spec contains (`pont-email-field`,
 * `pont-block` …): the widgets render those themselves.
 *
 * What is NOT hand-written is the element class behind each tag and the events
 * it fires: both come from core's `custom-elements.json`.
 *
 * - `fallback`: the element keeps a `[part="fallback"]` child until its first
 *   screen and then removes it (the flow widgets). The composites render their
 *   own children and have no such contract, so their wrappers offer no
 *   `fallback` prop.
 * - `react: false`, and no `name`: typed for a Vue template, wrapped by
 *   neither binding. `pont-signed-in` / `pont-signed-out` detach their
 *   children, which a framework must keep owning; both packages have
 *   `SignedIn` / `SignedOut` components over the provider's
 *   `pont-auth-changed` instead (pontkit-core docs/kit/provider.md).
 * - The provider's raw wrapper (`ProviderElement`) is composed by each
 *   package's `PontiveProvider`, which adds the SDK and the auth state.
 *
 * Every `pont-*` event the manifest lists for an element becomes a callback
 * prop (`pont-organization-changed` -> `onOrganizationChanged`), called with
 * the event itself so a cancelable one can be `preventDefault()`ed.
 */
export const WRAPPED = [
  // The raw element. The public `Provider` (packages/react/src/provider.ts)
  // composes it with the SDK injection and the React auth context.
  { tag: "pont-provider", name: "ProviderElement", props: "ProviderElementProps", provider: true },
  { tag: "pont-signed-in", react: false },
  { tag: "pont-signed-out", react: false },
  { tag: "pont-signin", name: "Signin", props: "FlowWidgetProps", fallback: true },
  { tag: "pont-signup", name: "Signup", props: "FlowWidgetProps", fallback: true },
  { tag: "pont-invitation", name: "Invitation", props: "FlowWidgetProps", fallback: true },
  { tag: "pont-consent", name: "Consent", props: "ConsentProps" },
  { tag: "pont-account-menu", name: "AccountMenu", props: "AccountMenuProps" },
  { tag: "pont-organization-switcher", name: "OrganizationSwitcher", props: "OrganizationSwitcherProps" },
  { tag: "pont-account-settings", name: "AccountSettings", props: "AccountSettingsProps" },
  { tag: "pont-member-management", name: "MemberManagement", props: "MemberManagementProps" },
  // Agent approvals (pontive-spec 51 §11.1, §11.4; pontkit-core 1.116.0+):
  // the signed-in user's inbox, and one request to decide.
  { tag: "pont-approvals", name: "Approvals", props: "ApprovalsProps" },
  { tag: "pont-approval", name: "Approval", props: "ApprovalProps" },
  // The billing widgets (beta: they need the instance's `billing` capability;
  // billing-svc docs/m17-design.md, Part 3, P69).
  { tag: "pont-checkout", name: "Checkout", props: "CheckoutProps" },
  { tag: "pont-billing-portal", name: "BillingPortal", props: "BillingPortalProps" },
  // The public pricing table (beta: the instance's `billing` capability; no
  // sign-in, so it needs no Provider; billing-svc docs/questions.md, P130).
  { tag: "pont-pricing-table", name: "PricingTable", props: "PricingTableProps" },
];
