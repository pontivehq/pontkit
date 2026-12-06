import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

import { PONTKIT_CORE_VERSION } from "./pontkit-core-version";

// The release the CDN loader fetches is decided at build time from the
// installed dev dependency. This pins the two invariants that make that safe:
// it is an exact version (immutable on the CDN, hashable), and it is the one
// this suite ran against.
describe("PONTKIT_CORE_VERSION", () => {
  it("is an exact release, never a range", () => {
    expect(PONTKIT_CORE_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it("is the release pinned in devDependencies", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));

    expect(pkg.devDependencies["@pontive/pontkit-core"]).toBe(
      PONTKIT_CORE_VERSION,
    );
  });

  // This used to assert the injected version fell inside a peerDependencies
  // range. There is no such range, and there must not be: a consumer never
  // installs core — this package FETCHES it from the CDN at a release the
  // platform decides. Declaring it as a dependency or a peer would make npm
  // install a second, pinned copy that nothing loads.
  it("does not make consumers install core", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));

    expect(pkg.dependencies?.["@pontive/pontkit-core"]).toBeUndefined();
    expect(pkg.peerDependencies?.["@pontive/pontkit-core"]).toBeUndefined();
    expect(pkg.devDependencies["@pontive/pontkit-core"]).toBe(
      PONTKIT_CORE_VERSION,
    );
  });
});

// The fallback release is what a page renders with when the runtime config
// can't be read, so it must register what the bindings wrap.
describe("the fallback release's bundle", () => {
  const bundle = () =>
    readFileSync(
      new URL(import.meta.resolve("@pontive/pontkit-core")).pathname,
      "utf8",
    );

  it("registers the elements the bindings wrap", () => {
    const source = bundle();

    for (const tag of [
      "pont-provider",
      "pont-signin",
      "pont-signup",
      "pont-account-menu",
      "pont-organization-switcher",
      "pont-account-settings",
      "pont-member-management",
      "pont-checkout",
      "pont-billing-portal",
      "pont-pricing-table",
    ]) {
      expect(source, tag).toContain(`"${tag}"`);
    }
  });
});
