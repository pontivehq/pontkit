// Resolves the exact @saasbase-io/core-elements release this package is built
// against, for vite.config.ts and vitest.config.ts to inject as
// __CORE_ELEMENTS_VERSION__.
//
// Read from the INSTALLED package rather than from package.json's
// devDependencies entry, so the value baked into the bundle is the release the
// tests actually ran with. The devDependency is pinned exactly and the lockfile
// makes the two agree; reading the installed one keeps a range typo in
// package.json from ever shipping as a range.
//
// Read as a file rather than `require`d: core-elements' `exports` map does not
// expose its package.json.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function coreElementsVersion() {
  const manifest = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "node_modules",
    "@saasbase-io",
    "core-elements",
    "package.json",
  );

  const { version } = JSON.parse(readFileSync(manifest, "utf8"));

  if (!EXACT.test(version)) {
    throw new Error(
      `@saasbase-io/core-elements resolved to ${JSON.stringify(version)}, ` +
        "which is not an exact release; pin it exactly in devDependencies",
    );
  }

  return version;
}
