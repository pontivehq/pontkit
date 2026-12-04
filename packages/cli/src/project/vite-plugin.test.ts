import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { detectProject } from "./detect";
import { scaffoldPlan, writeScaffold } from "./scaffold";

/**
 * The Vite + React plugin `init` writes, run for real: the browser bundle
 * gets the app's client id and none of the instance's secrets. Generated
 * under this package, so its imports of vite and pontkit resolve.
 */

const root = join(__dirname, "..", "..", ".test-tmp");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SECRET_VALUES = {
  PONTIVE_CLIENT_SECRET: "cs-must-not-ship-0123456789",
  PONTIVE_SECRET_KEY: "pontive_sk_sandbox_us_mustnotship0123456789",
  PONTIVE_SESSION_SECRET: "session-must-not-ship-0123456789abcdef",
};

function project(): string {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "vite-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", dependencies: { react: "19", vite: "7" } }));
  writeFileSync(join(dir, "tsconfig.json"), "{}");
  mkdirSync(join(dir, "src"));
  writeFileSync(
    join(dir, ".env.local"),
    [
      "PONTIVE_ISSUER=https://acme-k3x9q2pa-dev.auth.us.pontive.dev",
      "PONTIVE_CLIENT_ID=app_01visible",
      "PONTIVE_INSTANCE_ID=inst_01notneeded",
      ...Object.entries(SECRET_VALUES).map(([k, v]) => `${k}=${v}`),
    ].join("\n"),
  );
  writeScaffold(dir, scaffoldPlan(detectProject(dir)).files);
  return dir;
}

async function plugin(dir: string) {
  const mod = (await import(join(dir, "vite.pontive.ts"))) as { pontive: () => { name: string; config: (c: object, e: { mode: string; command: string }) => Record<string, any> } };
  return mod.pontive();
}

describe("the generated Vite plugin", () => {
  it("defines only the client id for the browser and proxies /__pontive to the issuer", async () => {
    const dir = project();
    const config = (await plugin(dir)).config({ root: dir }, { mode: "development", command: "serve" });

    expect(config.define).toEqual({ "import.meta.env.PONTIVE_CLIENT_ID": JSON.stringify("app_01visible") });
    expect(config).not.toHaveProperty("envPrefix");
    expect(Object.keys(config.server.proxy).every((path) => path.startsWith("/__pontive"))).toBe(true);
    for (const value of Object.values(SECRET_VALUES)) expect(JSON.stringify(config)).not.toContain(value);
  });

  it("builds a bundle that carries the client id and none of the secret variables", async () => {
    const dir = project();
    writeFileSync(join(dir, "index.html"), '<script type="module" src="/src/main.js"></script>');
    // Everything the browser could reach: the client id, and the whole env object.
    writeFileSync(join(dir, "src", "main.js"), "console.log(import.meta.env.PONTIVE_CLIENT_ID, JSON.stringify(import.meta.env));");

    await build({ root: dir, configFile: false, logLevel: "silent", plugins: [await plugin(dir)], build: { minify: false } });

    const assets = join(dir, "dist", "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("\n");
    expect(bundle).toContain("app_01visible");
    for (const [name, value] of Object.entries(SECRET_VALUES)) {
      expect(bundle).not.toContain(value);
      expect(bundle).not.toContain(name);
    }
    expect(bundle).not.toContain("inst_01notneeded");
  });
});
