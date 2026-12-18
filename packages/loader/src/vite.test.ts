// The Vite plugin (pontive-spec 61 §6): the auth proxy and the client id from
// the env files Vite reads, nothing else to the browser.
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ConfigEnv, Plugin, ResolvedConfig, UserConfig } from "vite";
import { pontive } from "./vite";

function project(files: Record<string, string>): string {
  // The real path: on macOS the temp directory is a symlink, which Vite's build resolves and then refuses as relative.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pontive-vite-"));
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(dir, name), contents);
  return dir;
}

async function configure(plugin: Plugin, config: UserConfig, mode = "development") {
  const hook = plugin.config as (c: UserConfig, e: ConfigEnv) => Promise<UserConfig>;
  const result = await hook(config, { mode, command: "serve" });
  const warn = vi.fn();
  (plugin.configResolved as (c: ResolvedConfig) => void)({ logger: { warn } } as unknown as ResolvedConfig);
  return { result, warn };
}

const ISSUER = "https://acme-a1b2c3.auth.us.pontive.com";

describe("pontive() for Vite", () => {
  it("proxies /__pontive to the issuer in dev and preview, from .env.local", async () => {
    const root = project({ ".env.local": `PONTIVE_ISSUER=${ISSUER}\nPONTIVE_CLIENT_ID=app_1\n` });
    const { result, warn } = await configure(pontive(), { root });

    const proxy = result.server?.proxy as Record<string, { target: string; changeOrigin: boolean; rewrite(p: string): string }>;
    expect(Object.keys(proxy).every((path) => path.startsWith("/__pontive/"))).toBe(true);
    expect(proxy["/__pontive/oauth2"]).toMatchObject({ target: ISSUER, changeOrigin: true });
    expect(proxy["/__pontive/oauth2"]!.rewrite("/__pontive/oauth2/token")).toBe("/oauth2/token");
    expect(result.preview?.proxy).toBe(result.server?.proxy);
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives the browser the client id and nothing else", async () => {
    const root = project({ ".env.local": `PONTIVE_ISSUER=${ISSUER}\nPONTIVE_CLIENT_ID=app_1\nPONTIVE_CLIENT_SECRET=never\n` });
    const { result } = await configure(pontive(), { root });

    expect(result.define).toEqual({ "import.meta.env.PONTIVE_CLIENT_ID": '"app_1"' });
    expect(JSON.stringify(result)).not.toContain("never");
  });

  it("gives the browser the identifier of the app's API too, when it has one", async () => {
    const root = project({ ".env.local": `PONTIVE_ISSUER=${ISSUER}\nPONTIVE_CLIENT_ID=app_1\nPONTIVE_API_IDENTIFIER=api://acme\n` });
    const { result } = await configure(pontive(), { root });

    expect(result.define).toEqual({
      "import.meta.env.PONTIVE_CLIENT_ID": '"app_1"',
      "import.meta.env.PONTIVE_API_IDENTIFIER": '"api://acme"',
    });
  });

  it("mounts the proxy where it is told", async () => {
    const root = project({ ".env.local": `PONTIVE_ISSUER=${ISSUER}\nPONTIVE_CLIENT_ID=app_1\n` });
    const { result } = await configure(pontive({ basePath: "/auth/" }), { root });

    expect(Object.keys(result.server?.proxy ?? {})).toContain("/auth/oauth2");
  });

  it("reads envDir, and the mode's files", async () => {
    const root = project({});
    const env = project({ ".env.staging": `PONTIVE_ISSUER=${ISSUER}\nPONTIVE_CLIENT_ID=app_staging\n` });
    const { result } = await configure(pontive(), { root, envDir: env }, "staging");

    expect(result.define).toEqual({ "import.meta.env.PONTIVE_CLIENT_ID": '"app_staging"' });
  });

  it("says what is missing, and proxies nothing without an issuer", async () => {
    const { result, warn } = await configure(pontive(), { root: project({}) });

    expect(result.server).toBeUndefined();
    expect(result.define).toEqual({ "import.meta.env.PONTIVE_CLIENT_ID": '""' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("PONTIVE_ISSUER and PONTIVE_CLIENT_ID not set"));
  });
});

describe("a bundle built with pontive()", () => {
  const SECRET_VALUES = {
    PONTIVE_CLIENT_SECRET: "cs-must-not-ship-0123456789",
    PONTIVE_SECRET_KEY: "pontive_sk_sandbox_us_mustnotship0123456789",
    PONTIVE_SESSION_SECRET: "session-must-not-ship-0123456789abcdef",
  };

  it("carries the client id and none of the other variables", async () => {
    const { build } = await import("vite");
    const { readdirSync, readFileSync, mkdirSync } = await import("node:fs");
    const root = project({
      ".env.local": [
        `PONTIVE_ISSUER=${ISSUER}`,
        "PONTIVE_CLIENT_ID=app_01visible",
        "PONTIVE_INSTANCE_ID=ins_01notneeded",
        ...Object.entries(SECRET_VALUES).map(([k, v]) => `${k}=${v}`),
      ].join("\n"),
      "index.html": '<script type="module" src="/main.js"></script>',
      // Everything the browser could reach: the client id, and the whole env object.
      "main.js": "console.log(import.meta.env.PONTIVE_CLIENT_ID, JSON.stringify(import.meta.env));",
    });
    mkdirSync(join(root, "dist"), { recursive: true });

    await build({ root, configFile: false, logLevel: "silent", plugins: [pontive()], build: { minify: false } });

    const assets = join(root, "dist", "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("\n");
    expect(bundle).toContain("app_01visible");
    for (const [name, value] of Object.entries(SECRET_VALUES)) {
      expect(bundle).not.toContain(value);
      expect(bundle).not.toContain(name);
    }
    expect(bundle).not.toContain("ins_01notneeded");
    expect(bundle).not.toContain(ISSUER);
  });
});
