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
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const source = join(root, "tests/types/consumer.ts");
const out = join(root, "tests/types/.generated");
const tsc = join(root, "node_modules/typescript/bin/tsc");

const SETTINGS = [
  { name: "node16", module: "node16", moduleResolution: "node16", files: ["consumer.mts", "consumer.cts"] },
  { name: "nodenext", module: "nodenext", moduleResolution: "nodenext", files: ["consumer.mts", "consumer.cts"] },
  { name: "bundler", module: "esnext", moduleResolution: "bundler", files: ["consumer.ts"] },
];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of ["consumer.mts", "consumer.cts", "consumer.ts"]) copyFileSync(source, join(out, file));

let failed = false;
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
          typeRoots: [join(root, "node_modules/@types")],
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

if (failed) process.exit(1);
