#!/usr/bin/env node
/**
 * Every pontkit package is released at the same version, always.
 *
 * This fails CI on anything that would let one drift:
 *
 * - a package.json version that differs from the others;
 * - a .release-please-manifest.json entry that disagrees, or a package missing from it;
 * - a package release-please does not know, or that is outside the linked group;
 * - a "release-as" on any package. A pin is a one-release tool: left in place
 *   it forces every later release to the same number, so a package already
 *   published at that number cannot release again while a new one can. That
 *   is how @pontive/pontkit-server reached npm at 1.0.4 without the
 *   @pontive/pontkit-nextjs change that depends on it. Use a "Release-As:"
 *   commit footer for a one-off instead.
 * - an internal dependency on a pontkit package at any other version.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));

const errors = [];

const dirs = readdirSync(join(root, "packages"))
  .filter((d) => existsSync(join(root, "packages", d, "package.json")))
  .map((d) => `packages/${d}`);

const pkgs = dirs.map((dir) => ({ dir, json: readJson(`${dir}/package.json`) }));
const version = pkgs[0].json.version;
const names = new Set(pkgs.map((p) => p.json.name));

for (const { dir, json } of pkgs) {
  if (json.version !== version) errors.push(`${dir}: version ${json.version}, expected ${version} (${pkgs[0].dir})`);

  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const [dep, range] of Object.entries(json[field] ?? {})) {
      if (names.has(dep) && range !== `^${version}`) {
        errors.push(`${dir}: ${field}.${dep} is "${range}", expected "^${version}"`);
      }
    }
  }
}

const manifest = readJson(".release-please-manifest.json");
for (const { dir } of pkgs) {
  if (manifest[dir] === undefined) errors.push(`.release-please-manifest.json: ${dir} is missing`);
  else if (manifest[dir] !== version) errors.push(`.release-please-manifest.json: ${dir} is ${manifest[dir]}, expected ${version}`);
}

const config = readJson("release-please-config.json");
const linked = (config.plugins ?? []).find((p) => p.type === "linked-versions");
if (!linked) errors.push("release-please-config.json: no linked-versions plugin");

for (const { dir, json } of pkgs) {
  const entry = config.packages?.[dir];
  if (!entry) {
    errors.push(`release-please-config.json: ${dir} is not a release-please package`);
    continue;
  }

  if (entry["release-as"] !== undefined) {
    errors.push(`release-please-config.json: ${dir} pins "release-as": "${entry["release-as"]}"; remove it`);
  }

  const component = entry.component ?? json.name.replace(/^@[^/]+\//, "");
  if (linked && !linked.components.includes(component)) {
    errors.push(`release-please-config.json: ${component} is not in the linked-versions group`);
  }
}

if (errors.length > 0) {
  console.error("pontkit packages are not in lockstep:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(`pontkit packages in lockstep at ${version}: ${pkgs.map((p) => p.json.name).join(", ")}`);
