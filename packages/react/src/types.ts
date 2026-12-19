/**
 * Props of the element wrappers.
 *
 * Hand-written: which inputs a React host gets is a product decision. The callback props are not here: they are generated
 * from the manifest's events (./elements.generated.ts, `…Events`).
 *
 * Every prop is assigned to the element as a property once it is defined (see
 * ./wrap.ts), so the names are the elements' property names, not their
 * attribute names (`apiBaseUrl`, not `api-base-url`).
 *
 * The core types are imported as types only; see ./elements.generated.ts.
 */
import type { ReactNode } from "react";
import type { PageRuntimeConfig } from "@pontive/pontkit-loader";
import type {
  AccountClient,
  AccountMenuItem,
  AccountSettingsContent,
  AccountSettingsLayout,
  AccountSettingsMode,
  AccountSettingsOrientation,
  AppSdkConfig,
  ApprovalSource,
  BrandingEntitlements,
  CheckoutPackageRequest,
  MemberManagementMode,
  ProviderSdk,
  PublicPackage,
  SessionChange,
  WidgetClient,
} from "@pontive/pontkit-core";

export type {
  AccountClient,
  AccountMenuItem,
  ApprovalRequest,
  ApprovalSource,
  AuthState,
  BillingAccount,
  BillingContract,
  BillingSubject,
  CheckoutPackageRequest,
  ProviderSdk,
  PublicPackage,
  SessionChange,
  WidgetClient,
} from "@pontive/pontkit-core";

/**
 * Events core declares on `HTMLElementEventMap` are typed from there; this
 * covers the ones it fires without declaring.
 */
interface UndeclaredEvents {
  "pont-session-changed": CustomEvent<SessionChange>;
}

/** The event a generated `on…` callback receives: the DOM event itself. */
export type PontEvent<K extends string> = K extends keyof HTMLElementEventMap
  ? HTMLElementEventMap[K]
  : K extends keyof UndeclaredEvents
    ? UndeclaredEvents[K]
    : CustomEvent<unknown>;

/** Server mode: who is signed in, as `providerProps()` gives it. Nothing secret. */
export interface ProviderSession {
  user: { sub: string; email?: string; name?: string; username?: string; picture?: string };
  organization: { id: string; roles: string[]; permissions: string[] } | null;
}

/** An API of the app's that sign-in is for (pontive-spec 61 §7.2). */
export interface ProviderApi {
  /** The API's identifier, exactly as registered, e.g. `api://acme`. Required. */
  resource: string;
  /** The API's scopes to ask for, e.g. `["read"]`. */
  scopes?: string[];
}

/** The inputs of `<pont-provider>` (pontkit-core docs/kit/provider.md). */
export interface ProviderInputProps {
  /** Required. */
  appId: string;
  /** Required: a hostname, a `/path` on this origin (the auth proxy, `/__pontive`), or a base URL. */
  domain: string;
  /** BCP-47 tags in preference order; empty lets the server negotiate. */
  locales?: string;
  signinUrl?: string;
  signupUrl?: string;
  invitationUrl?: string;
  /** Where a signed-in user is sent from the sign-in, sign-up and invitation pages. */
  signinRedirectUrl?: string;
  /** "Continue here instead" (default: `signinRedirectUrl`). */
  continueHereUrl?: string;
  /** The OAuth scopes every flow asks for. Member management needs `pontive:org:member:*`. */
  scope?: string | string[];
  /**
   * An API of yours the app calls, registered with Pontive. Sign-in names it
   * and asks for its scopes after `scope`, so the session's access token is
   * addressed to the API; `useAccessToken()` gives the token to send it as
   * `Authorization: Bearer`. Browser mode only: in server mode the app's
   * server names its API (`@pontive/server`'s `api`). A new object with the
   * same API each render is no change.
   */
  api?: ProviderApi;
  /** The organization a sign-in starts in. */
  organizationId?: string;
  /**
   * `"server"`: the app's server holds the session (a confidential app with
   * embedded sign-in, pontive-spec 52). Each flow's start goes to the app's
   * server, which binds it to an authorization request it pushes, and the
   * flow ends in a code for its callback. Who is signed in is the server's
   * (`session`): `<SignedIn>`, `<SignedOut>` and `<Authenticated>` follow it,
   * and the signed-in widgets draw their tokens through the SDK's route. Gate
   * on the server too (`auth()`, the middleware). `@pontive/nextjs`'s
   * `providerProps()` sets it, with `domain`, for an app with a client secret.
   * Default: browser mode.
   */
  mode?: "browser" | "server";
  /**
   * Server mode: who is signed in, or null for nobody (`providerProps()`
   * gives it, pontive-spec 52 §15.3). Nothing secret: the signed-in widgets
   * draw their tokens from the SDK's `widget-token` route.
   */
  session?: ProviderSession | null;
  /**
   * The auth domain the signed-in widgets call for the user's own `/v1/me`,
   * when `domain` reaches only the frontend API (server mode, where
   * `providerProps()` sets it). Default: `domain`.
   */
  issuer?: string;
  /**
   * The authz host, for the entitlement check (`https://authz.us.pontive.com`).
   * Default: `apiBaseUrl` with its `api.` label made `authz.`.
   */
  authzBaseUrl?: string;
  /**
   * The regional API the default account client calls for organization
   * management (`https://api.us.pontive.com`, routes under `/v1`). Absolute
   * http(s) only: the auth proxy forwards the auth domain's `/v1/me`, not the
   * API host's routes. Default: the instance's, from its runtime config.
   */
  apiBaseUrl?: string;
  /** The identifier to pre-fill (default: the URL's `login_hint`). */
  loginHint?: string;
  /** Default on. `false` keeps a signed-in user on the auth pages. */
  autoRedirect?: boolean;
  /** `"none"` opts out of linking the published theme. */
  theme?: string;
  /**
   * Where the development banner's *Claim it* goes on an unclaimed
   * development instance (pontkit-core 1.86.0+). @pontive/nextjs's
   * `providerProps()` sets it in keyless mode; leave it unset otherwise, and
   * the banner links to the docs on claiming.
   */
  claimUrl?: string;
  /**
   * The instance's runtime config, as the app's server read it
   * (`@pontive/nextjs`'s `providerProps()` sets it). The page then loads the
   * kit without asking for it first, and names the kit's files in its head
   * when rendered on the server (pontive-spec 52 §14.5). Leave it to
   * `providerProps()`; without it the runtime config is read in the browser.
   */
  runtimeConfig?: PageRuntimeConfig;
  /**
   * For framework bindings whose server streams the provider's props in
   * (`@pontive/nextjs`'s `pontive.Provider`): while true, the provider holds
   * the kit, so no element acts on props it does not have yet, and the kit
   * loads once they have come, with the runtime config among them. An app
   * never sets it.
   */
  propsPending?: boolean;
  /** Extra request headers for the SDK and the default account client. */
  headers?: Record<string, string>;
  /** The app's own account client; wins over the default one. */
  accountClient?: AccountClient;
  /**
   * The app's own SDK options and callbacks (`onFlowStateChange`,
   * `onAuthenticated` …). The provider chains them after its own; don't call
   * `Auth.configure()` yourself.
   */
  config?: AppSdkConfig;
}

/** The raw `<pont-provider>` wrapper's props: the inputs plus the SDK. */
export interface ProviderElementProps extends ProviderInputProps {
  children?: ReactNode;
  sdk?: ProviderSdk;
}

/** `pont-signin`, `pont-signup`, `pont-invitation`. */
export interface FlowWidgetProps {
  /**
   * Shown until the first screen renders, then removed by the widget.
   */
  fallback?: ReactNode | null;
  /** The widget's own client. Inside a `PontiveProvider` it uses the provider's. */
  client?: WidgetClient;
  /** Its own branding entitlements. Inside a `PontiveProvider` it uses the provider's. */
  branding?: BrandingEntitlements;
  /** Default `sys_signin-flow-passkey` / `sys_signup-flow`; none for the invitation. */
  flowId?: string;
}

/** `pont-consent` (the OAuth consent page). */
export interface ConsentProps {
  /** The page's `consent_request` parameter. */
  consentRequest: string;
  /** Where auth-api is (default: this origin, which the session cookie needs). */
  baseUrl?: string;
  locales?: string;
  branding?: BrandingEntitlements;
}

/** What every account widget takes. */
interface AccountWidgetProps {
  /** Its own account client. Inside a `PontiveProvider` it uses the provider's. */
  client?: AccountClient;
}

export interface AccountMenuProps extends AccountWidgetProps {
  /** Where "Account settings" goes when `onAccountSettings` doesn't cancel. */
  accountSettingsUrl?: string;
  /** Entries between "Account settings" and "Log out". */
  items?: AccountMenuItem[];
}

export interface OrganizationSwitcherProps extends AccountWidgetProps {
  /** Reload the page after a switch (for server-rendered pages). */
  reloadOnSwitch?: boolean;
  /** The button's text while the session acts in no organization. */
  emptyLabel?: string;
}

export interface AccountSettingsProps extends AccountWidgetProps {
  mode?: AccountSettingsMode;
  orientation?: AccountSettingsOrientation;
  widgetsLayout?: AccountSettingsLayout;
  /** Modal mode: whether the dialog is open. */
  open?: boolean;
  content?: AccountSettingsContent | null;
}

export interface MemberManagementProps extends AccountWidgetProps {
  /** The organization to manage (default: the session's). */
  organizationId?: string;
  mode?: MemberManagementMode;
  /** Modal mode: whether the dialog is open. */
  open?: boolean;
  heading?: string;
  description?: string;
  /** 5, 10 or 25. */
  pageSize?: number;
}

/**
 * `pont-approvals`: the signed-in user's approvals inbox, the requests they
 * may decide (pontkit-core docs/kit/approvals.md; pontive-spec 51 §11.4).
 * Needs `pontive:me:read`, and `pontive:me:manage` to decide; Review opens a
 * request in `pont-approval`, whose `pont-approval-reauthenticate` the app
 * handles (deciding needs a recent sign-in).
 */
export interface ApprovalsProps extends AccountWidgetProps {
  /** Preferred languages for the request screens. */
  locales?: string;
  /** Rows a page, 1 to 100 (default 10). */
  pageSize?: number;
}

/**
 * `pont-approval`: one approval request to approve or deny (pontkit-core
 * docs/kit/approval.md; pontive-spec 51 §11.1). Inside an app use
 * `source="account"`; the default, `frontend`, is the hosted `/approve` page.
 */
export interface ApprovalProps extends AccountWidgetProps {
  /** Required: the request's id (`apr_...`). */
  approvalRequest: string;
  /** `account`: the signed-in user's `/v1/me` routes; `frontend` (default): the hosted page's frontend API. */
  source?: ApprovalSource;
  /** Where auth-api is, for `source="frontend"` (default: this origin, which the session cookie needs). */
  baseUrl?: string;
  locales?: string;
  /** Its own branding entitlements. Inside a `PontiveProvider` it uses the provider's. */
  branding?: BrandingEntitlements;
}

/**
 * How a billing widget is laid out: inside the app (`embedded`, the default),
 * or as a whole page (`page`), as the hosted checkout and portal on the billing
 * host lay it out (pontkit-core docs/kit/checkout.md and
 * docs/kit/billing-portal.md; billing-svc P142).
 */
export type BillingLayout = "embedded" | "page";

/**
 * `pont-checkout` (beta: needs the instance's `billing` capability; pontkit-core
 * docs/kit/checkout.md).
 */
export interface CheckoutProps extends AccountWidgetProps {
  /**
   * The packages offered: ids or keys, each with `:` and its frequencies
   * (`"pkg_pro:monthly,annual pkg_team"`), or the same as an array.
   */
  packages?: string | CheckoutPackageRequest[];
  /** Where the browser goes once the session completes (default: this page). */
  successUrl?: string;
  /** Where "Cancel" goes; no Cancel button without it. */
  cancelUrl?: string;
  /** A checkout session the client's server created (`chks_...`); `packages` is then ignored. */
  session?: string;
  /** The Customer's subject, `org_...`: there is no user subject (default: as billing-svc resolves it, the token's organization). */
  subject?: string;
  heading?: string;
  /** `page`: laid out as a whole page, the plans and summary beside the payment card (default `embedded`). */
  layout?: BillingLayout;
}

/**
 * `pont-billing-portal` (beta: needs the instance's `billing` capability;
 * pontkit-core docs/kit/billing-portal.md).
 */
export interface BillingPortalProps extends AccountWidgetProps {
  /**
   * The Customer's subject, `org_...`: there is no user subject (default: as
   * billing-svc resolves it, the token's organization). A suspended
   * organization's owner reaches it this way.
   */
  subject?: string;
  heading?: string;
  description?: string;
  /** `page`: laid out as a whole page, each section a card (default `embedded`). */
  layout?: BillingLayout;
}

/**
 * `pont-pricing-table` (beta: needs the instance's `billing` capability;
 * pontkit-core docs/kit/pricing-table.md). Public: it reads the instance's
 * plans with no sign-in, so it needs no `PontiveProvider`; inside one it takes the
 * provider's `apiBaseUrl`.
 */
export interface PricingTableProps {
  /** Required: the instance whose plans to show (`ins_...`). */
  instanceId: string;
  /** The management API (default: the provider's, else `region`'s). */
  apiBaseUrl?: string;
  /** `us`, `eu` or `au`, when no API base is given. */
  region?: string;
  /** The billing frequency shown first (default: monthly when offered). */
  frequency?: string;
  /**
   * Each plan's link: `{package}` (its key), `{package_id}` and `{frequency}`
   * are filled in; or a function of the plan and the frequency. Without it the
   * call to action is a button, and `onPricingTableSelect` handles it.
   */
  ctaHref?: string | ((pkg: PublicPackage, frequency: string) => string);
  heading?: string;
}
