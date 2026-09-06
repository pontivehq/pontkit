// Resolves the exact @pontive/pontkit-core release this package is built
// against, for vite.config.ts and vitest.config.ts to inject as
// __CORE_ELEMENTS_VERSION__.
//
// Read from the INSTALLED package rather than from package.json's
// devDependencies entry, so the value baked into the bundle is the release the
// tests actually ran with. The devDependency is pinned exactly and the lockfile
// makes the two agree; reading the installed one keeps a range typo in
// package.json from ever shipping as a range.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function coreElementsVersion() {
  // Resolved rather than assembled from a path. This used to join
  // "../node_modules/@pontive/pontkit-core", which only holds when the package
  // is installed beside its consumer — in a workspace npm hoists it to the root
  // and that path does not exist.
  //
  // Resolving an entry point rather than package.json on purpose: core's
  // `exports` map does not expose package.json, so requiring it directly
  // throws ERR_PACKAGE_PATH_NOT_EXPORTED.
  const require = createRequire(import.meta.url);
  const entry = require.resolve("@pontive/pontkit-core");
  const root = entry.slice(0, entry.indexOf("@pontive/pontkit-core") + "@pontive/pontkit-core".length);

  const { version } = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));

  if (!EXACT.test(version)) {
    throw new Error(
      `@pontive/pontkit-core resolved to ${JSON.stringify(version)}, ` +
        "which is not an exact release; pin it exactly in devDependencies",
    );
  }

  return version;
}
