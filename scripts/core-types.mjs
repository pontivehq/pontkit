#!/usr/bin/env node
/**
 * Bundles the @pontive/pontkit-core types a package's declarations use into the
 * package itself, as dist/pontkit-core.d.cts, and points those imports at it.
 *
 * The element classes and the props' types (`SignIn`, `AccountClient`,
 * `AuthState`, …) are core's. Core is never installed in an app: the loader
 * fetches it from the CDN at the release the platform decides, so it is only a
 * devDependency here. A declaration importing "@pontive/pontkit-core" would
 * then resolve to nothing in an app, and with skipLibCheck every element and
 * prop type built on it silently turns into `any`. Depending on core instead
 * would install it, with lit and the rest of its dependencies, for types alone,
 * and put a second copy of the elements in node_modules that an app could
 * import and register next to the CDN's.
 *
 * So, run after `vite build` and before scripts/declarations.mjs, from the
 * package's directory:
 *
 * - every name the declarations import from "@pontive/pontkit-core" is bundled,
 *   with what it references, into dist/pontkit-core.d.cts. Core is inlined, and
 *   so is every library its types reach that the package does not itself
 *   depend on (lit, for the element classes' base);
 * - of the global augmentations, core's tag-name and event maps are kept (they
 *   type the `pont-*` tags and the `detail` the bindings' event props hand
 *   over), with lit's `Symbol.metadata`. Lit's runtime global and the Trusted
 *   Types globals stay out of an app's global scope;
 * - the bundle is type-checked on its own, so a name the bundler left
 *   undeclared fails the build rather than reaching an app as `any`;
 * - "@pontive/pontkit-core" in the declarations becomes "./pontkit-core.cjs",
 *   that file, from the ES module declarations and from their CommonJS twins
 *   (scripts/declarations.mjs leaves a specifier with its extension alone).
 *
 * The types are those of the core release the package is built against (its
 * devDependency, the release the wrappers are generated from). Fails when the
 * bundle would still import a package the package does not depend on.
 *
 *   node ../../scripts/core-types.mjs [distDir]
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

import ts from "typescript";

const require = createRequire(import.meta.url);
const { generateDtsBundle } = require("dts-bundle-generator");

const CORE = "@pontive/pontkit-core";
/**
 * One file for the ES module and the CommonJS declarations alike. A .d.cts may
 * be imported from either, and a single copy matters: core's tag-name map
 * names its element classes, which TypeScript compares by declaration, so two
 * copies of the bundle in one program would conflict.
 */
const BUNDLE = "pontkit-core.d.cts";
/**
 * The global augmentations kept: core's for its tags and events, and lit's
 * `Symbol.metadata`, which lit's own types use.
 */
const KEPT_GLOBALS = new Set(["HTMLElementTagNameMap", "HTMLElementEventMap", "DocumentEventMap", "SymbolConstructor"]);

const dist = resolve(process.argv[2] ?? "dist");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const dependencies = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }));

function declarations(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return declarations(path);
    return path.endsWith(".d.ts") ? [path] : [];
  });
}

const CORE_SPECIFIER = /(["'])@pontive\/pontkit-core\1/g;
const NAMED = /\b(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']@pontive\/pontkit-core["']/g;
const INLINE = /\bimport\(\s*["']@pontive\/pontkit-core["']\s*\)\.(\w+)/g;

const files = declarations(dist);
const names = new Set();
for (const file of files) {
  const text = readFileSync(file, "utf8");
  const uses = text.match(CORE_SPECIFIER)?.length ?? 0;
  let understood = 0;
  for (const [, list] of text.matchAll(NAMED)) {
    understood++;
    for (const item of list.split(",")) {
      const name = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0];
      if (name) names.add(name);
    }
  }
  for (const [, name] of text.matchAll(INLINE)) {
    understood++;
    names.add(name);
  }
  if (understood !== uses) {
    throw new Error(`${relative(process.cwd(), file)}: imports ${CORE} in a form other than named imports and exports`);
  }
}

if (names.size === 0) {
  console.log(`${relative(process.cwd(), dist) || "."}: no ${CORE} types to bundle`);
  process.exit(0);
}

// The entry sits in dist so that "@pontive/pontkit-core" resolves from here.
const entry = join(dist, ".pontkit-core-entry.ts");
const tsconfig = join(dist, ".pontkit-core-tsconfig.json");
writeFileSync(entry, `export type { ${[...names].sort().join(", ")} } from "${CORE}";\n`);
writeFileSync(
  tsconfig,
  JSON.stringify({
    compilerOptions: {
      target: "es2022",
      module: "esnext",
      moduleResolution: "bundler",
      lib: ["es2022", "dom", "dom.iterable"],
      strict: true,
      skipLibCheck: true,
      declaration: true,
      types: [],
    },
    files: [entry],
  }),
);

/** The package a bare specifier names: `lit/directive.js` -> `lit`, `@lit/context` -> `@lit/context`. */
const packageOf = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

/** The packages a declaration file imports, read from its syntax (its doc comments show imports too). */
function externals(code) {
  const source = ts.createSourceFile(BUNDLE, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Set(source.typeReferenceDirectives.map((directive) => directive.fileName));
  const visit = (node) => {
    let specifier;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      specifier = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    }
    if (specifier && ts.isStringLiteral(specifier) && !specifier.text.startsWith(".")) out.add(packageOf(specifier.text));
    ts.forEachChild(node, visit);
  };
  visit(source);

  return out;
}

/** The directory of package `name` as Node resolves it from `from`. */
function packageDir(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dirname(dir) === dir) throw new Error(`${name} is not installed (from ${from})`);
  }
}

/**
 * Core and every package its dependencies reach, but those the package depends
 * on itself: all of them are inlined. lit's types re-export lit-element's and
 * @lit/reactive-element's, which the bundler drops without a word unless they
 * are named here too. A @types/ package is named as well by what it types.
 */
function inlinedLibraries() {
  const out = new Set();
  const queue = [[CORE, dist]];
  while (queue.length > 0) {
    const [name, from] = queue.shift();
    if (out.has(name) || dependencies.has(name)) continue;
    out.add(name);
    if (name.startsWith("@types/")) out.add(name.slice("@types/".length).replace(/^(.+)__(.+)$/, "@$1/$2"));
    const dir = packageDir(name, from);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) queue.push([dep, dir]);
  }

  return out;
}

let bundle;
const inlined = inlinedLibraries();
try {
  for (;;) {
    [bundle] = generateDtsBundle(
      [
        {
          filePath: entry,
          libraries: { inlinedLibraries: [...inlined] },
          output: { inlineDeclareGlobals: true, noBanner: true, exportReferencedTypes: false },
        },
      ],
      { preferredConfigPath: tsconfig },
    );
    const missing = [...externals(bundle)].filter((name) => !dependencies.has(name) && !inlined.has(name));
    if (missing.length === 0) break;
    for (const name of missing) inlined.add(name);
  }
} finally {
  rmSync(entry, { force: true });
  rmSync(tsconfig, { force: true });
}

const stray = [...externals(bundle)].filter((name) => !dependencies.has(name));
if (stray.length > 0) {
  throw new Error(`${BUNDLE} still imports ${stray.join(", ")}, which ${pkg.name} does not depend on`);
}

/** Drops every global augmentation but KEPT_GLOBALS, and `declare global` blocks left empty. */
function keepGlobals(code) {
  const source = ts.createSourceFile(BUNDLE, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const cuts = [];
  for (const statement of source.statements) {
    if (!ts.isModuleDeclaration(statement) || statement.name.text !== "global") continue;
    const body = statement.body && ts.isModuleBlock(statement.body) ? statement.body.statements : [];
    const kept = body.filter((node) => ts.isInterfaceDeclaration(node) && KEPT_GLOBALS.has(node.name.text));
    if (kept.length === 0) {
      cuts.push([statement.getFullStart(), statement.getEnd()]);
      continue;
    }
    for (const node of body) if (!kept.includes(node)) cuts.push([node.getFullStart(), node.getEnd()]);
  }
  let out = code;
  for (const [start, end] of cuts.sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + out.slice(end);

  return out;
}

const version = JSON.parse(readFileSync(require.resolve(`${CORE}/package.json`, { paths: [dist] }), "utf8")).version;
const header = `// The ${CORE}@${version} types ${pkg.name} uses, bundled by scripts/core-types.mjs:\n// core is loaded from the CDN at runtime and never installed in an app.\n\n`;
writeFileSync(join(dist, BUNDLE), header + keepGlobals(bundle));

// The bundle must stand on its own: a name the bundler left undeclared would
// be `any` in an app, as silently as the import this replaces.
const check = ts.createProgram([join(dist, BUNDLE)], {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.Node16,
  moduleResolution: ts.ModuleResolutionKind.Node16,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  strict: true,
  noEmit: true,
  types: [],
  skipDefaultLibCheck: true,
});
const problems = ts.getPreEmitDiagnostics(check).filter((d) => d.file?.fileName === join(dist, BUNDLE) || !d.file);
if (problems.length > 0) {
  const host = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => process.cwd(), getNewLine: () => "\n" };
  throw new Error(`${BUNDLE} does not type-check on its own:\n${ts.formatDiagnostics(problems.slice(0, 20), host)}`);
}

for (const file of files) {
  const text = readFileSync(file, "utf8");
  if (!text.includes(CORE)) continue;
  let target = relative(dirname(file), join(dist, "pontkit-core.cjs")).split("\\").join("/");
  if (!target.startsWith(".")) target = `./${target}`;
  writeFileSync(file, text.replace(CORE_SPECIFIER, (_, quote) => `${quote}${target}${quote}`));
}

console.log(
  `${relative(process.cwd(), dist) || "."}: ${names.size} ${CORE}@${version} types bundled into ${BUNDLE}`,
);
