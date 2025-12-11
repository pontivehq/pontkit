import { Style } from "../styles";

export interface Container {
  type: "flex_column" | "flex_row";
  alignment?: "start" | "center" | "end";
  children: UIElement[];
}

export interface ValidationRule {
  type:
    | "required"
    | "min_length"
    | "max_length"
    | "min_value"
    | "max_value"
    | "email"
    | "phone"
    | "date"
    | "regex"
    | "field_match";
  error_message: string;
  length?: number;
  value?: string;
  regex?: string;
  field_match?: string;
}

export type ValidationOnEvent = "change" | "blur" | "submit";

export interface Input {
  type:
    | "number"
    | "text"
    | "password"
    | "email"
    | "hidden"
    | "search"
    | "tel"
    | "url"
    | "date"
    | "month"
    | "week"
    | "time"
    | "datetime-local"
    | "range"
    | "color"
    | "file";

  placeholder?: string;
  autocomplete?: string;
  hint?: string;
  initial_value?: string;
  data_key?: string;
  validation?: { rules: ValidationRule[]; on_event: ValidationOnEvent };
}

export interface ImageVariants {
  dark?: string;
  light?: string;
  //can add more themes or variants here...
}

export interface Image {
  image_url: string;
  link_url?: string;
}

export interface Spinner {
  size: number;
}

export interface Gap {
  type: "vertical" | "horizontal";
  size: string;
}

export interface Label {
  content: string;
}

export interface Logo {
  image_url: string;
}

export interface Watermark {
  image_url: string;
  label: string;
}

export interface Text {
  content: string;
  text_alignment?: "left" | "center" | "right";
}

export interface Html {
  content: string;
}

export interface Button {
  type: "secondary" | "link" | "default" | "destructive" | "outline" | "ghost";
  text?: string;
  icon_url?: string;
  event: string;
  requires_valid?: string[];
  submit?: boolean;
}

export interface Divider {
  text?: string;
}

export interface Checkbox {
  label?: string;
  initial_value?: boolean;
  data_key?: string;
  validation?: { rules: ValidationRule[]; on_event: ValidationOnEvent };
}

export interface OTP {
  length: number;
  timeout: number;
  variant?: "digits_only" | "with_spacing" | "with_separator" | "simple";
  data_key?: string;
  event?: string;
  resend?: {
    text?: Text;
    button?: Button;
  };
}

export interface Error {
  message: string;
}

export interface CountdownProperties {
  duration?: number;
  redirect_url?: string;
  content?: string;
}

export type DataElement =
  | {
      element_type: "checkbox";
      id: string;
      properties: Checkbox;
      style: Style;
      class: string;
      data_key: string;
    }
  | {
      element_type: "input";
      id: string;
      properties: Input;
      style: Style;
      class: string;
      data_key: string;
    }
  | {
      element_type: "otp";
      id: string;
      properties: OTP;
      style: Style;
      class: string;
      data_key: string;
    };

export type UIElement =
  | {
      element_type: "container";
      id: string;
      properties: Container;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "label";
      id: string;
      properties: Label;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "gap";
      id: string;
      properties: Gap;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "html";
      id: string;
      properties: Html;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "input";
      id: string;
      properties: Input;
      style: Style;
      class: string;
      data_key?: string;
      hidden?: boolean;
    }
  | {
      element_type: "image";
      id: string;
      properties: Image;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "spinner";
      id: string;
      properties: Spinner;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "logo";
      id: string;
      properties: Logo;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "text";
      id: string;
      properties: Text;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "button";
      id: string;
      properties: Button;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "divider";
      id: string;
      properties: Divider;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "checkbox";
      id: string;
      properties: Checkbox;
      style: Style;
      class: string;
      data_key?: string;
      hidden?: boolean;
    }
  | {
      element_type: "otp";
      id: string;
      properties: OTP;
      style: Style;
      class: string;
      data_key?: string;
      hidden?: boolean;
    }
  | {
      element_type: "error";
      id: string;
      properties: Error;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "watermark";
      id: string;
      properties: Watermark;
      style: Style;
      class: string;
      hidden?: boolean;
    }
  | {
      element_type: "countdown";
      id: string;
      properties: CountdownProperties;
      style: Style;
      class: string;
      hidden?: boolean;
    };

export interface RenderSpec {
  root_container: UIElement;
}

export interface EventResponse {
  next_screen: string;
  state: string;
  session_token: string;
  render_spec: RenderSpec;
}
