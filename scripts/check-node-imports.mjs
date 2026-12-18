// Every published entry, loaded by plain Node from the built packages: as an
// ES module and with require. An app's tests, its scripts and its server
// import these outside any bundler, and Node resolves less than a bundler
// does (a subpath of a package with no exports map, such as next/navigation,
// only by its file name). Run after the build.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

let failed = 0;
for (const dir of readdirSync("packages")) {
  const manifest = `packages/${dir}/package.json`;
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.private || !pkg.exports) continue;
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpath.includes("*") || subpath === "./package.json" || /\.(css|json)$/.test(subpath)) continue;
    const specifier = pkg.name + subpath.slice(1);
    for (const kind of ["import", "require"]) {
      if (typeof target === "object" && !(kind in target) && !("default" in target)) continue;
      const args =
        kind === "import"
          ? ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`]
          : ["-e", `require(${JSON.stringify(specifier)})`];
      try {
        execFileSync(process.execPath, args, { stdio: "pipe" });
      } catch (err) {
        failed++;
        const reason = String(err.stderr).split("\n").find((line) => /Error/.test(line)) ?? String(err.stderr).trim();
        console.error(`${kind} ${specifier}: ${reason}`);
      }
    }
  }
}
if (failed > 0) process.exit(1);
console.log("every entry loads in Node, as an ES module and with require");
