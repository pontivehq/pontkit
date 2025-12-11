export type Breakpoints =
  | "xs"
  | "sm"
  | "md"
  | "lg"
  | "xl"
  | "2xl"
  | "3xl"
  | "4xl";
export interface Style {
  [prop: string]: string | number | undefined | null | Style;
}

export interface ICustomizationOptions {
  class?: string;
  style?: Style;
  rule?: "override" | "merge";
  font?:
    | "font-geist"
    | "font-inter"
    | "font-roboto"
    | "font-open-sans"
    | "font-lato"
    | "font-montserrat";
}

export interface ICustomizations {
  byType?: {
    loader?: {
      spinner?: ICustomizationOptions;
      linear?: ICustomizationOptions;
    };
    logo?: ICustomizationOptions;
    buttons?: {
      defaultButton?: ICustomizationOptions;
      secondaryButton?: ICustomizationOptions;
      linkButton?: ICustomizationOptions;
      outlineButton?: ICustomizationOptions;
      ghostButton?: ICustomizationOptions;
      destructiveButton?: ICustomizationOptions;
    };
    errors?: {
      inputError?: ICustomizationOptions;
      serviceError?: ICustomizationOptions;
    };
    inputs?: {
      inputContainer?: ICustomizationOptions;
      inputField?: ICustomizationOptions;
      inputHint?: ICustomizationOptions;
    };
    labels?: {
      inputLabel?: ICustomizationOptions;
      checkboxLabel?: ICustomizationOptions;
    };
    divider?: {
      dividerContainer?: ICustomizationOptions;
      dividerLine?: ICustomizationOptions;
      dividerText?: ICustomizationOptions;
    };
    timer?: {
      countdowns?: ICustomizationOptions;
    };
    userProfile?: {
      container?: ICustomizationOptions;
      sidebar?: ICustomizationOptions;
      sidebarTabs?: ICustomizationOptions;
      sidebarBurgerMenu?: ICustomizationOptions;
      userProfileCard?: {
        container?: ICustomizationOptions;
        header?: {
          container?: ICustomizationOptions;
          title?: ICustomizationOptions;
        };
        editForm?: ICustomizationOptions;
      };
    };
  };
  byId?: Record<string, ICustomizationOptions>;
  config?: {
    breakpoints?: Partial<Record<Breakpoints, string>>;
    font?:
      | "font-geist"
      | "font-inter"
      | "font-roboto"
      | "font-open-sans"
      | "font-lato"
      | "font-montserrat";
  };
}
