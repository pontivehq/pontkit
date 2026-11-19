import { describe, it, expect } from "vitest";
import {
  isPont2Element,
  isPontElement,
  PONT2_ELEMENTS,
  PONT2_PREFIX,
  PONT_ELEMENTS,
} from "./index";

// Vue's `isCustomElement`: a tag it answers false for is resolved as a Vue
// component, which fails at runtime with only a warning.
describe("isPontElement", () => {
  it("accepts the wrapped legacy tags, as before", () => {
    for (const tag of PONT_ELEMENTS) expect(isPontElement(tag)).toBe(true);
  });

  it("accepts every pont2 tag by prefix: widgets, primitives, render-spec elements", () => {
    for (const tag of ["pont2-provider", "pont2-signed-in", "pont2-prim-button", "pont2-email-field"]) {
      expect(isPontElement(tag)).toBe(true);
      expect(isPont2Element(tag)).toBe(true);
    }
  });

  it("leaves everything else to Vue", () => {
    for (const tag of ["div", "MyComponent", "pont2", "pontx-signin", "router-view"]) {
      expect(isPontElement(tag)).toBe(false);
    }
    expect(isPont2Element("pont-signin")).toBe(false);
  });
});

describe("PONT2_ELEMENTS", () => {
  it("lists the app-facing pont2 tags, all under the prefix", () => {
    expect(PONT2_PREFIX).toBe("pont2-");
    expect(PONT2_ELEMENTS).toContain("pont2-provider");
    expect(PONT2_ELEMENTS).toContain("pont2-member-management");
    expect(PONT2_ELEMENTS.every((tag) => tag.startsWith(PONT2_PREFIX))).toBe(true);
    expect(PONT2_ELEMENTS.some((tag) => tag.startsWith("pont2-prim-"))).toBe(false);
  });
});
