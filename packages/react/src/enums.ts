export enum USER_PROFILE_TAB_VALUES {
  PROFILE = "Profile",
  SECURITY = "Security",
  APPEARANCE = "Appearance",
  NOTIFICATION = "Notification",
}

export enum USER_PROFILE_TAB_LIST {
  PROFILE = "Profile",
  SECURITY = "Security",
  APPEARANCE = "Appearance",
  NOTIFICATION = "Notification",
}

export enum USER_PROFILE_MODE {
  MODAL = "MODAL",
  PAGE = "PAGE",
}

export enum USER_PROFILE_SIDEBAR_DISPLAY_TYPE {
  BURGER = "BURGER",
  REGULAR = "REGULAR",
}

export enum USER_PROFILE_ORIENTATION {
  VERTICAL = "VERTICAL",
  HORIZONTAL = "HORIZONTAL",
}

export enum USER_PROFILE_WIDGETS_LAYOUT {
  COLUMN = "COLUMN",
  ROW = "ROW",
}

export interface IProfileContentCustomizations {
  account?: IProfileWidgetCustomization;
  personalInfo?: IProfileWidgetCustomization;
  locations?: IProfileWidgetCustomization;
  urls?: IProfileWidgetCustomization;
}

export interface IProfileWidgetCustomization {
  icon?: HTMLElement | Element;
  title?: string;
}

export enum MEMBER_MANAGEMENT_MODE {
  MODAL = "MODAL",
  PAGE = "PAGE",
}

export type MenuItem = {
  id?: string;
  label: string;
  type?: "action" | "toggle" | "select"; // default 'action'
  // action
  href?: string;
  onClick?: (e: Event, item?: MenuItem) => void;
  icon?: any | string;
  // toggle
  checked?: boolean;
  onToggle?: (checked: boolean) => void;
  // select
  options?: Array<{ value: string; label: string }>;
  value?: string;
  onSelect?: (value: string) => void;
};
