import { describe, it, expect } from "vitest";
import { isPontElement, PONT_ELEMENTS, PONT_PREFIX } from "./index";

// Vue's `isCustomElement`: a tag it answers false for is resolved as a Vue
// component, which fails at runtime with only a warning.
describe("isPontElement", () => {
  it("accepts every pont tag by prefix: widgets, primitives, render-spec elements", () => {
    for (const tag of [...PONT_ELEMENTS, "pont-prim-button", "pont-email-field"]) {
      expect(isPontElement(tag)).toBe(true);
    }
  });

  it("leaves everything else to Vue", () => {
    for (const tag of ["div", "MyComponent", "pont", "pontx-signin", "router-view"]) {
      expect(isPontElement(tag)).toBe(false);
    }
  });
});

describe("PONT_ELEMENTS", () => {
  it("lists the app-facing tags, all under the prefix", () => {
    expect(PONT_PREFIX).toBe("pont-");
    expect(PONT_ELEMENTS).toContain("pont-provider");
    expect(PONT_ELEMENTS).toContain("pont-member-management");
    expect(PONT_ELEMENTS).toContain("pont-checkout");
    expect(PONT_ELEMENTS).toContain("pont-billing-portal");
    expect(PONT_ELEMENTS).toContain("pont-pricing-table");
    expect(PONT_ELEMENTS).toContain("pont-approvals");
    expect(PONT_ELEMENTS).toContain("pont-approval");
    expect(PONT_ELEMENTS.every((tag) => tag.startsWith(PONT_PREFIX))).toBe(true);
    expect(PONT_ELEMENTS.some((tag) => tag.startsWith("pont-prim-"))).toBe(false);
  });
});
