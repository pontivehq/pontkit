#!/usr/bin/env node
/**
 * Makes a package's emitted declarations resolve under every TypeScript
 * moduleResolution a consumer may use: node16, nodenext and bundler.
 *
 * vite-plugin-dts writes each source file's declarations as they are written
 * in source, with extensionless relative imports (`from './auth'`). Bundler
 * resolution reads those; node16 and nodenext do not, and a consumer on either
 * silently gets `any` for everything behind such an import. So, run after
 * `vite build` from the package's directory:
 *
 * - every relative specifier in dist/**\/*.d.ts gets its extension:
 *   `./auth` -> `./auth.js`, `./server` -> `./server/index.js`;
 * - every .d.ts gets a .d.cts twin whose specifiers end in .cjs, for the
 *   package.json `require` condition. Without it, a CommonJS consumer under
 *   node16 is handed ESM declarations for a CJS file and refuses them.
 *
 * Fails on a relative specifier that names no declaration file, rather than
 * publishing one that cannot resolve.
 *
 *   node ../../scripts/declarations.mjs [distDir]
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "dist");

function declarations(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return declarations(path);
    return path.endsWith(".d.ts") ? [path] : [];
  });
}

// `from "./x"`, `import("./x")` and `import "./x"`, with either quote.
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']*)\2/g;

function withExtension(file, specifier) {
  if (/\.(js|cjs|mjs|json)$/.test(specifier)) return specifier;
  const base = resolve(dirname(file), specifier);
  if (existsSync(`${base}.d.ts`)) return `${specifier}.js`;
  if (existsSync(join(base, "index.d.ts"))) return `${specifier.replace(/\/$/, "")}/index.js`;
  throw new Error(`${relative(process.cwd(), file)}: "${specifier}" names no declaration file`);
}

const files = declarations(dist);
for (const file of files) {
  const esm = readFileSync(file, "utf8").replace(SPECIFIER, (_, lead, quote, spec) => `${lead}${quote}${withExtension(file, spec)}${quote}`);
  const cjs = esm.replace(SPECIFIER, (_, lead, quote, spec) => `${lead}${quote}${spec.replace(/\.js$/, ".cjs")}${quote}`);
  writeFileSync(file, esm);
  writeFileSync(file.replace(/\.d\.ts$/, ".d.cts"), cjs);
}

console.log(`${relative(process.cwd(), dist) || "."}: ${files.length} declaration files resolve under node16 and bundler, each with a .d.cts twin`);
