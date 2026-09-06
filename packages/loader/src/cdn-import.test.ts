import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The CDN import must stay invisible to bundlers.
//
// `loadWebComponents` imports a full URL resolved at runtime. A bundler that
// tries to resolve that statically cannot, and the way each one fails is the
// problem: webpack and Turbopack rewrite a dynamic import with a variable
// specifier into a module-graph lookup, then throw `Cannot find module
// 'https://…'` at runtime without making a network request. The message names
// the CDN, so the failure reads as an outage at jsDelivr rather than a build
// setting here — which is exactly how long it took to find the first time.
//
// This asserts on the source rather than on behaviour because the behaviour only
// appears inside someone else's bundler. What it really guards is intent: three
// stacked comments on one import look redundant, and deleting the "unused" ones
// silently breaks every consumer using that bundler.

const source = readFileSync(
  resolve(__dirname, "load-web-components.ts"),
  "utf8",
);

describe("the CDN dynamic import", () => {
  it("carries an ignore directive for every bundler we support", () => {
    const directives = ["webpackIgnore: true", "turbopackIgnore: true", "@vite-ignore"];

    for (const directive of directives) {
      expect(source, `${directive} is missing — that bundler will try to resolve the URL`)
        .toContain(directive);
    }
  });

  it("keeps them on the import itself, where a bundler reads them", () => {
    // Anywhere else they are just a comment. The directive has to sit inside the
    // import() call, between the parenthesis and the specifier.
    const call = /await import\(([\s\S]*?)\);/.exec(source);

    expect(call).not.toBeNull();
    expect(call![1]).toContain("webpackIgnore: true");
    expect(call![1]).toContain("turbopackIgnore: true");
    expect(call![1]).toContain("@vite-ignore");
  });
});
