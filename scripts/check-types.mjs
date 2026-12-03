#!/usr/bin/env node
/**
 * Every published entry type-checks for a consumer on any moduleResolution:
 * tests/types/consumer.ts compiled as an ES module (.mts) and as CommonJS
 * (.cts) under node16 and nodenext, and as a plain .ts under bundler, against
 * the built packages. Run `npm run build` first.
 *
 * With skipLibCheck on, as most apps set it, an import that cannot resolve
 * inside a package's declarations is no error: the export turns into `any`.
 * The consumer file's `NotAny` assertions are what fail then. (A relative
 * import naming no file already fails the build, in scripts/declarations.mjs.)
 *
 * The consumer is compiled where an app would be: outside this repository,
 * with a node_modules holding only what installing the packages gives an app.
 * Each package is copied there as npm publishes it (package.json and dist), and
 * next to them sit only the packages' own dependencies and peers, linked from
 * this repository's node_modules. Inside the repository, the root node_modules
 * also holds every devDependency, @pontive/pontkit-core and lit among them, so
 * a declaration importing one of those would resolve here and nowhere else.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "tests/types/consumer.ts");
const tsc = join(root, "node_modules/typescript/bin/tsc");

/** The published packages the consumer imports. */
const PACKAGES = ["loader", "server", "react", "nextjs", "vue"];

/** Types an app installs itself next to its framework. */
const APP_TYPES = ["@types/node", "@types/react", "@types/react-dom"];

const SETTINGS = [
  { name: "node16", module: "node16", moduleResolution: "node16", files: ["consumer.mts", "consumer.cts"] },
  { name: "nodenext", module: "nodenext", moduleResolution: "nodenext", files: ["consumer.mts", "consumer.cts"] },
  { name: "bundler", module: "esnext", moduleResolution: "bundler", files: ["consumer.ts"] },
];

const out = mkdtempSync(join(tmpdir(), "pontkit-check-types-"));
const modules = join(out, "node_modules");

const manifests = PACKAGES.map((dir) => {
  const path = join(root, "packages", dir);
  return { path, manifest: JSON.parse(readFileSync(join(path, "package.json"), "utf8")) };
});
const own = new Set(manifests.map(({ manifest }) => manifest.name));

for (const { path, manifest } of manifests) {
  const target = join(modules, manifest.name);
  mkdirSync(target, { recursive: true });
  cpSync(join(path, "package.json"), join(target, "package.json"));
  for (const entry of manifest.files ?? ["dist"]) cpSync(join(path, entry), join(target, entry), { recursive: true });
}

const installed = new Set(APP_TYPES);
for (const { manifest } of manifests) {
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
    if (!own.has(name)) installed.add(name);
  }
}
for (const name of installed) {
  const from = join(root, "node_modules", name);
  if (!existsSync(from)) throw new Error(`${name} is not installed in this repository: npm ci first`);
  mkdirSync(dirname(join(modules, name)), { recursive: true });
  symlinkSync(from, join(modules, name), "dir");
}

for (const file of ["consumer.mts", "consumer.cts", "consumer.ts"]) {
  writeFileSync(join(out, file), readFileSync(source, "utf8"));
}

let failed = false;
try {
  for (const setting of SETTINGS) {
    const tsconfig = join(out, `tsconfig.${setting.name}.json`);
    writeFileSync(
      tsconfig,
      JSON.stringify(
        {
          compilerOptions: {
            module: setting.module,
            moduleResolution: setting.moduleResolution,
            target: "es2022",
            lib: ["es2022", "dom", "dom.iterable"],
            jsx: "react-jsx",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: ["node"],
          },
          files: setting.files,
        },
        null,
        2,
      ),
    );

    try {
      execFileSync(process.execPath, [tsc, "-p", tsconfig], { cwd: out, stdio: "pipe", encoding: "utf8" });
      console.log(`${setting.name}: ${setting.files.join(", ")} type-check`);
    } catch (error) {
      failed = true;
      console.error(`${setting.name}: ${setting.files.join(", ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`);
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

if (failed) process.exit(1);
