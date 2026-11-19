/**
 * Props of the pont2 wrappers (`@pontive/pontkit-react/pont2`).
 *
 * Hand-written, like the legacy ./types.ts: which inputs a React host gets is
 * a product decision. The callback props are not here: they are generated
 * from the manifest's events (./elements.generated.ts, `…Events`).
 *
 * Every prop is assigned to the element as a property once it is defined (see
 * ../wrap.ts), so the names are the elements' property names, not their
 * attribute names (`apiBaseUrl`, not `api-base-url`).
 *
 * The core types are imported as types only; see ./elements.generated.ts.
 */
import type { ReactNode } from "react";
import type {
  AccountClient,
  AccountMenuItem,
  AccountSettingsContent,
  AccountSettingsLayout,
  AccountSettingsMode,
  AccountSettingsOrientation,
  AppSdkConfig,
  BrandingEntitlements,
  MemberManagementMode,
  ProviderSdk,
  SessionChange,
  WidgetClient,
} from "@pontive/pontkit-core/pont2";

export type {
  AccountClient,
  AccountMenuItem,
  AuthState,
  ProviderSdk,
  SessionChange,
  WidgetClient,
} from "@pontive/pontkit-core/pont2";

/**
 * Events core declares on `HTMLElementEventMap` are typed from there; this
 * covers the ones it fires without declaring.
 */
interface UndeclaredEvents {
  "pont2-session-changed": CustomEvent<SessionChange>;
}

/** The event a generated `on…` callback receives: the DOM event itself. */
export type Pont2Event<K extends string> = K extends keyof HTMLElementEventMap
  ? HTMLElementEventMap[K]
  : K extends keyof UndeclaredEvents
    ? UndeclaredEvents[K]
    : CustomEvent<unknown>;

/** The inputs of `<pont2-provider>` (pontkit-core pont2/docs/kit/provider.md). */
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
  /** The organization a sign-in starts in. */
  organizationId?: string;
  /**
   * The management gateway the default account client calls
   * (`https://api.us.pontive.com`). Absolute http(s) only: the auth proxy does
   * not forward `/me` or `/mgmt/v1`.
   */
  apiBaseUrl?: string;
  /** The identifier to pre-fill (default: the URL's `login_hint`). */
  loginHint?: string;
  /** Default on. `false` keeps a signed-in user on the auth pages. */
  autoRedirect?: boolean;
  /** `"none"` opts out of linking the published theme. */
  theme?: string;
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

/** The raw `<pont2-provider>` wrapper's props: the inputs plus the SDK. */
export interface ProviderElementProps extends ProviderInputProps {
  children?: ReactNode;
  sdk?: ProviderSdk;
}

/** `pont2-signin`, `pont2-signup`, `pont2-invitation`. */
export interface FlowWidgetProps {
  /**
   * Shown until the first screen renders, then removed by the widget
   * (pontkit-core tracker F-17).
   */
  fallback?: ReactNode | null;
  /** The widget's own client. Inside a `Pont2Provider` it uses the provider's. */
  client?: WidgetClient;
  /** Its own branding entitlements. Inside a `Pont2Provider` it uses the provider's. */
  branding?: BrandingEntitlements;
  /** Default `sys_signin-flow-passkey` / `sys_signup-flow`; none for the invitation. */
  flowId?: string;
}

/** `pont2-consent` (the OAuth consent page). */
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
  /** Its own account client. Inside a `Pont2Provider` it uses the provider's. */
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
