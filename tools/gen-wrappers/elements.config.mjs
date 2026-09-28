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
