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

    expect(pkg.devDependencies["@saasbase-io/core-elements"]).toBe(
      CORE_ELEMENTS_VERSION,
    );
  });

  it("falls inside the range this package declares for consumers", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const range: string = pkg.peerDependencies["@saasbase-io/core-elements"];
    const major = range.replace(/^\^/, "").split(".")[0];

    expect(range.startsWith("^")).toBe(true);
    expect(CORE_ELEMENTS_VERSION.split(".")[0]).toBe(major);
  });
});
