// types/react-props.ts
import { ReactNode } from "react";
import {
  IProfileContentCustomizations,
  IProfileWidgetCustomization,
  MEMBER_MANAGEMENT_MODE,
  MenuItem,
  USER_PROFILE_MODE,
  USER_PROFILE_ORIENTATION,
  USER_PROFILE_SIDEBAR_DISPLAY_TYPE,
  USER_PROFILE_WIDGETS_LAYOUT,
} from "./enums";
import type { EnvConfig } from "@pontive/pontkit-core";

type WithChildren = {
  children?: ReactNode;
  /**
   * Placeholder rendered inside the element until it has something real to
   * show, at which point the element removes it.
   *
   * `fallbackChildren` used to sit alongside this, asking for the children to
   * stand in as the placeholder while the CDN loaded. Widgets no longer wait on
   * the CDN to render — the tag goes out with the server response and upgrades
   * in place — so children are already on the page throughout that window and
   * the flag had nothing left to switch on.
   */
  fallback?: ReactNode | null;
};
type WithRenderSpec = { renderSpec?: string | null };

type WidgetLayout =
  | "ROW"
  | "COLUMN"
  | typeof USER_PROFILE_WIDGETS_LAYOUT.ROW
  | typeof USER_PROFILE_WIDGETS_LAYOUT.COLUMN;

type CommonWidgetProps = WithChildren & {
  showIcons?: boolean;
  Layout?: WidgetLayout;
  content?: IProfileWidgetCustomization | null;
};

export interface ProviderProps {
  children?: ReactNode;
  autoRedirect?: boolean;
  env: EnvConfig;
  locale?: string;
}

export interface LayoutProps extends WithChildren, WithRenderSpec {}

export interface PreviewProps extends WithChildren, WithRenderSpec {}

export interface SignInProps extends WithChildren {}

export interface SignUpProps extends WithChildren {}

export interface AccountMenuProps extends WithChildren {
  accountSettingsPath?: string;
  menuItems?: MenuItem[];
}

/** What a switch reports: the organization and what the user holds there. */
export interface OrganizationChangedDetail {
  organizationId: string;
  roles: string[];
  permissions: string[];
}

/**
 * Props for `<OrganizationSwitcher>`, a menu of the organizations the signed-in
 * user belongs to. Choosing one moves the session there (new tokens, no
 * sign-in). Renders nothing for a signed-out user or one with no organizations.
 */
export interface OrganizationSwitcherProps extends WithChildren {
  /** Reload the page after a switch — for server-rendered pages. */
  reloadOnSwitch?: boolean;
  /** Trigger label while the session acts in no organization. */
  emptyLabel?: string;
  /** Called after a switch; refetch whatever depends on the organization. */
  onOrganizationChanged?: (detail: OrganizationChangedDetail) => void;
  /** Called when a switch is refused; the session is unchanged. */
  onSwitchFailed?: (detail: { organizationId: string; error: unknown }) => void;
}

export interface AccountSettingsProps extends WithChildren {
  showAvatarMenu?: boolean;
  orientation?:
    | "VERTICAL"
    | "HORIZONTAL"
    | typeof USER_PROFILE_ORIENTATION.HORIZONTAL
    | typeof USER_PROFILE_ORIENTATION.VERTICAL;
  mobileDisplay?:
    | "REGULAR"
    | "BURGER"
    | typeof USER_PROFILE_SIDEBAR_DISPLAY_TYPE.REGULAR
    | typeof USER_PROFILE_SIDEBAR_DISPLAY_TYPE.BURGER;
  mode?:
    | "PAGE"
    | "MODAL"
    | typeof USER_PROFILE_MODE.PAGE
    | typeof USER_PROFILE_MODE.MODAL;
  widgetsLayout?: WidgetLayout;
  content?: IProfileContentCustomizations | null;
}

export interface MemberManagementProps extends WithChildren {
  mode?:
    | "PAGE"
    | "MODAL"
    | typeof MEMBER_MANAGEMENT_MODE.PAGE
    | typeof MEMBER_MANAGEMENT_MODE.MODAL;
  title?: string;
  description?: string;
  organizationId: string;
}

// Widget-specific props
export interface AccountInfoProps extends WithChildren {
  account?: AccountInfo;
  showAvatarMenu?: boolean;
  toggleAvatarMenu: (e: Event) => void;
  onAvatarChange: () => void;
  onAvatarRemove: () => void;
  showIcons?: boolean;
  content?: IProfileWidgetCustomization | null;
  otpVariant?: "simple" | "with_spacing" | "with_separator" | "digits_only";
  otpLength?: number;
  Layout?: WidgetLayout;
}

export interface LocationInfoProps extends CommonWidgetProps {
  locationInfo?: LocationInfo;
}

export interface UrlsInfoProps extends CommonWidgetProps {
  URLsInfo?: URLsInfo;
}

export interface PersonalInfoProps extends CommonWidgetProps {
  personal?: PersonalInfo;
}

export interface PersonalInfo {
  username: string;
  first: string;
  middle: string;
  last: string;
  nickname: string;
  gender: string;
  bio: string;
}

export interface URLsInfo {
  website: string;
}

export interface LocationInfo {
  location: string;
  zoneInfo: string;
}

export interface AccountInfo {
  email: string;
  phone: string;
  avatar: string;
}
