import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

import { CORE_ELEMENTS_VERSION } from "./core-elements-version";

// The release the CDN loader fetches is decided at build time from the
// installed dev dependency. This pins the two invariants that make that safe:
// it is an exact version (immutable on the CDN, hashable), and it is the one
// this suite ran against.
describe("CORE_ELEMENTS_VERSION", () => {
  it("is an exact release, never a range", () => {
    expect(CORE_ELEMENTS_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  });

  it("is the release pinned in devDependencies", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));

    expect(pkg.devDependencies["@pontive/pontkit-core"]).toBe(
      CORE_ELEMENTS_VERSION,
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
      CORE_ELEMENTS_VERSION,
    );
  });
});

// The fallback release is also what a page renders pont2 with when the
// runtime config can't be read, and what the pont2 bindings read off the
// window: one bundle carrying both kits (pontkit-core decision D4), whose
// `useAuthProvider()` is the `Auth` that `Pont2Provider` injects.
describe("the fallback release's bundle", () => {
  const bundle = () =>
    readFileSync(
      new URL(import.meta.resolve("@pontive/pontkit-core")).pathname,
      "utf8",
    );

  it("registers the pont2 elements the bindings wrap", () => {
    const source = bundle();

    for (const tag of [
      "pont2-provider",
      "pont2-signin",
      "pont2-account-menu",
      "pont2-organization-switcher",
      "pont2-account-settings",
      "pont2-member-management",
    ]) {
      expect(source, tag).toContain(`"${tag}"`);
    }
  });

  it("still exports useAuthProvider, the SDK the loader wraps and the bindings inject", () => {
    expect(bundle()).toMatch(/\bas useAuthProvider\b/);
  });
});
