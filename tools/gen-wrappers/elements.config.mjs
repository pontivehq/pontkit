/**
 * Which of core's elements each binding exposes, and under what name.
 *
 * Deliberately hand-written. Core registers 269 elements; a binding wraps the
 * dozen a host application actually mounts, and the React name and props type
 * are product decisions rather than facts about the element.
 *
 * What is NOT hand-written is the element CLASS for each tag — that comes from
 * the manifest, because it is the part that drifts. Two already have: the class
 * behind `pont-preview` is `PreviewComponent`, and behind `pont-layout` it is
 * `PontKitLayout`. Both were aliased by hand here until this generator existed,
 * and neither is guessable from the tag.
 */
export const WRAPPED = [
  // The raw element wrapper. The public `Provider` in packages/react/src/index.ts
  // composes this with AuthStateProvider so <SignedIn>/<SignedOut> can read the
  // session as React context, not only as a Lit context.
  { tag: "pont-provider", name: "ProviderElement", props: "ProviderProps" },
  { tag: "pont-preview", name: "Preview", props: "PreviewProps" },
  { tag: "pont-layout", name: "Layout", props: "LayoutProps" },
  { tag: "pont-signin", name: "Signin", props: "SignInProps" },
  { tag: "pont-signup", name: "Signup", props: "SignUpProps" },
  { tag: "pont-account-settings", name: "AccountSettings", props: "AccountSettingsProps" },
  { tag: "pont-member-management", name: "MemberManagement", props: "MemberManagementProps" },
  { tag: "pont-account-menu", name: "AccountMenu", props: "AccountMenuProps" },
  { tag: "pont-organization-switcher", name: "OrganizationSwitcher", props: "OrganizationSwitcherProps" },
  { tag: "pont-account-info", name: "AccountInfo", props: "AccountInfoProps" },
  { tag: "pont-location-info", name: "LocationInfo", props: "LocationInfoProps" },
  { tag: "pont-urls-info", name: "UrlsInfo", props: "UrlsInfoProps" },
  { tag: "pont-personal-info", name: "PersonalInfo", props: "PersonalInfoProps" },
];

/**
 * pont2's app-facing elements (`@pontive/pontkit-core/pont2`, read from
 * `pont2/custom-elements.json`), exported by `@pontive/pontkit-react/pont2`.
 *
 * Only what an application mounts: the provider, the flow widgets, consent and
 * the account widgets. Not the `pont2-prim-*` primitives, and not the catalog
 * elements a render spec contains (`pont2-email-field`, `pont2-block` …): the
 * widgets render those themselves.
 *
 * - `fallback`: the element keeps a `[part="fallback"]` child until its first
 *   screen and then removes it (the flow widgets, pontkit-core tracker F-17).
 *   The composites render their own children and have no such contract, so
 *   their wrappers offer no `fallback` prop.
 * - `react: false`: Vue types only. `pont2-signed-in` / `pont2-signed-out`
 *   detach their children, which React must keep owning; the React subpath
 *   has `SignedIn` / `SignedOut` components over the provider's
 *   `pont2-auth-changed` instead (pontkit-core pont2/docs/kit/provider.md).
 *
 * Every `pont2-*` event the manifest lists for an element becomes a callback
 * prop (`pont2-organization-changed` -> `onOrganizationChanged`), called with
 * the event itself so a cancelable one can be `preventDefault()`ed.
 */
export const PONT2_WRAPPED = [
  // The raw element. The public `Pont2Provider` (packages/react/src/pont2/
  // provider.ts) composes it with the SDK injection and the React auth context.
  { tag: "pont2-provider", name: "ProviderElement", props: "ProviderElementProps", provider: true },
  { tag: "pont2-signed-in", react: false },
  { tag: "pont2-signed-out", react: false },
  { tag: "pont2-signin", name: "Signin", props: "FlowWidgetProps", fallback: true },
  { tag: "pont2-signup", name: "Signup", props: "FlowWidgetProps", fallback: true },
  { tag: "pont2-invitation", name: "Invitation", props: "FlowWidgetProps", fallback: true },
  { tag: "pont2-consent", name: "Consent", props: "ConsentProps" },
  { tag: "pont2-account-menu", name: "AccountMenu", props: "AccountMenuProps" },
  { tag: "pont2-organization-switcher", name: "OrganizationSwitcher", props: "OrganizationSwitcherProps" },
  { tag: "pont2-account-settings", name: "AccountSettings", props: "AccountSettingsProps" },
  { tag: "pont2-member-management", name: "MemberManagement", props: "MemberManagementProps" },
];
