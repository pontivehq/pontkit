import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readEnvLocal, readKeyless } from "../project/files";
import { SECRETS, errorBody, expectNoSecrets, fakeFetch, json, provisioned, runCli, tempProject } from "../testing";

const NEXT = { "package.json": { name: "acme-notes", dependencies: { next: "15.1.0", react: "19" } }, "tsconfig.json": "{}", "app/page.tsx": "", "package-lock.json": "{}" };

function api() {
  return fakeFetch((call) => {
    if (call.method === "POST" && call.path === "/v1/unclaimed-instances") return provisioned(call);
    return json(404, errorBody("not_found"));
  });
}

describe("pontive init, signed out", () => {
  it("installs the @pontive package, scaffolds, provisions with an encryption key and writes the local files", async () => {
    const dir = tempProject(NEXT);
    const { fetch, calls } = api();
    const execs: string[][] = [];
    const { code, result, stdout, all } = await runCli(dir, ["init"], {
      fetch,
      env: { CLAUDECODE: "1", PONTIVE_REGION: "eu", PONTIVE_API_URL: "https://api.example.test" },
      exec: async (cmd, args) => (execs.push([cmd, ...args]), 0),
    });

    expect(code).toBe(0);
    expect(stdout).toHaveLength(1);
    expectNoSecrets(all);

    expect(execs).toEqual([["npm", "install", "@pontive/nextjs"]]);

    const provision = calls[0];
    expect(provision.headers["x-idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(provision.body).toEqual({
      name: "Acme Notes",
      region: "eu",
      app: { type: "web" },
      encryption_key: { kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String) },
      client: { name: "pontive-cli", version: "9.9.9", agent: "claude-code" },
    });

    const env = (await readEnvLocal(dir));
    expect(Object.fromEntries(env)).toEqual({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_CLIENT_ID: "app_01test",
      PONTIVE_CLIENT_SECRET: SECRETS.client_secret,
      PONTIVE_SESSION_SECRET: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      PONTIVE_SECRET_KEY: SECRETS.secret_key,
      PONTIVE_INSTANCE_ID: "ins_01test",
    });
    expect(await readKeyless(dir)).toEqual({
      instance_id: "ins_01test",
      issuer: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      app_id: "app_01test",
      claim_token: SECRETS.claim_token,
      expires_at: "2026-12-09T10:00:00Z",
      region: "eu",
    });
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".env.local\n.pontive/\n");
    expect(existsSync(join(dir, "app/api/auth/[...pontive]/route.ts"))).toBe(true);

    expect(result).toMatchObject({
      ok: true,
      command: "init",
      framework: "nextjs",
      package_manager: "npm",
      installed: ["@pontive/nextjs"],
      instance: { status: "provisioned", instance_id: "ins_01test", region: "eu", expires_at: "2026-12-09T10:00:00Z" },
      env: { added: expect.arrayContaining(["PONTIVE_SECRET_KEY"]), kept: [] },
    });
  });

  it("asks for a spa app with loopback redirects for Vite + React, and no client secret", async () => {
    const dir = tempProject({ "package.json": { dependencies: { react: "19", vite: "7" } } });
    const { fetch, calls } = api();
    const { code } = await runCli(dir, ["init", "--skip-install"], { fetch });
    expect(code).toBe(0);
    expect(calls[0].body.app).toEqual({ type: "spa", redirect_uris: ["http://localhost/", "http://127.0.0.1/"] });
    const env = (await readEnvLocal(dir));
    expect(env.has("PONTIVE_CLIENT_SECRET")).toBe(false);
    expect(env.has("PONTIVE_SESSION_SECRET")).toBe(false);
  });

  it.each([
    ["Python", { "pyproject.toml": '[project]\nname = "notes-api"\n', "uv.lock": "" }, "python", "uv add pontive"],
    ["Go", { "go.mod": "module github.com/acme/notes-api\n" }, "go", "go get github.com/pontivehq/pontive-go/serverauth"],
  ])("gives a %s project the instance and .env.local, and installs and writes nothing else", async (_, files, framework, step) => {
    const dir = tempProject(files);
    const { fetch, calls } = api();
    const execs: string[][] = [];
    const { code, result } = await runCli(dir, ["init"], { fetch, exec: async (cmd, args) => (execs.push([cmd, ...args]), 0) });

    expect(code).toBe(0);
    expect(execs).toEqual([]);
    expect(calls[0].body).toMatchObject({ name: "Notes Api", app: { type: "web" } });
    expect(Object.fromEntries(await readEnvLocal(dir))).toMatchObject({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_CLIENT_ID: "app_01test",
      PONTIVE_CLIENT_SECRET: SECRETS.client_secret,
      PONTIVE_SESSION_SECRET: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(await readKeyless(dir)).toMatchObject({ instance_id: "ins_01test", claim_token: SECRETS.claim_token });
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".env.local\n.pontive/\n");
    expect(readdirSync(dir).sort()).toEqual([".env.local", ".gitignore", ".pontive", ...Object.keys(files)].sort());

    expect(result).toMatchObject({ ok: true, framework, installed: [], files: { written: [], skipped: [] } });
    expect((result as { next_steps: string[] }).next_steps.join("\n")).toContain(step);
  });

  it("--tenancy-mode b2b provisions b2b and writes PONTIVE_TENANCY_MODE, which a b2c instance leaves out (pontive-spec 54 §3 point 16)", async () => {
    const dir = tempProject(NEXT);
    const b2b = fakeFetch((call) => provisioned(call, { tenancy_mode: call.body?.tenancy_mode ?? "b2c" }));
    const { code } = await runCli(dir, ["init", "--skip-install", "--tenancy-mode", "b2b"], { fetch: b2b.fetch });
    expect(code).toBe(0);
    expect(b2b.calls[0].body.tenancy_mode).toBe("b2b");
    expect((await readEnvLocal(dir)).get("PONTIVE_TENANCY_MODE")).toBe("b2b");

    const plain = tempProject(NEXT);
    const b2c = api();
    await runCli(plain, ["init", "--skip-install"], { fetch: b2c.fetch });
    expect(b2c.calls[0].body).not.toHaveProperty("tenancy_mode");
    expect((await readEnvLocal(plain)).has("PONTIVE_TENANCY_MODE")).toBe(false);
  });

  it("takes the tenancy mode from PONTIVE_TENANCY_MODE when --tenancy-mode is not given, and the flag wins", async () => {
    const fromEnv = fakeFetch((call) => provisioned(call, { tenancy_mode: call.body?.tenancy_mode ?? "b2c" }));
    await runCli(tempProject(NEXT), ["init", "--skip-install"], { fetch: fromEnv.fetch, env: { CLAUDECODE: "1", PONTIVE_TENANCY_MODE: "b2b" } });
    expect(fromEnv.calls[0].body.tenancy_mode).toBe("b2b");

    const fromFile = fakeFetch((call) => provisioned(call, { tenancy_mode: call.body?.tenancy_mode ?? "b2c" }));
    await runCli(tempProject({ ...NEXT, ".env.local": "PONTIVE_TENANCY_MODE=b2b\n" }), ["init", "--skip-install"], { fetch: fromFile.fetch });
    expect(fromFile.calls[0].body.tenancy_mode).toBe("b2b");

    const flag = fakeFetch((call) => provisioned(call, { tenancy_mode: call.body?.tenancy_mode ?? "b2c" }));
    await runCli(tempProject(NEXT), ["init", "--skip-install", "--tenancy-mode", "b2c"], { fetch: flag.fetch, env: { CLAUDECODE: "1", PONTIVE_TENANCY_MODE: "b2b" } });
    expect(flag.calls[0].body.tenancy_mode).toBe("b2c");
  });

  it("refuses a tenancy mode that is neither b2b nor b2c, provisioning nothing", async () => {
    for (const [argv, env] of [
      [["init", "--skip-install", "--tenancy-mode", "B2B"], { CLAUDECODE: "1" }],
      [["init", "--skip-install"], { CLAUDECODE: "1", PONTIVE_TENANCY_MODE: "team" }],
    ] as const) {
      const { fetch, calls } = api();
      const { code, result } = await runCli(tempProject(NEXT), [...argv], { fetch, env });
      expect(code).toBe(1);
      expect(result.error.code).toBe("invalid_arguments");
      expect(calls).toHaveLength(0);
    }
  });

  it("--reset replaces the PONTIVE_TENANCY_MODE line with the new instance's mode", async () => {
    const dir = tempProject(NEXT);
    const echo = () => fakeFetch((call) => provisioned(call, { tenancy_mode: call.body?.tenancy_mode ?? "b2c", instance_id: "ins_02new" }));
    await runCli(dir, ["init", "--skip-install", "--tenancy-mode", "b2b"], { fetch: echo().fetch });
    expect((await readEnvLocal(dir)).get("PONTIVE_TENANCY_MODE")).toBe("b2b");

    const reset = echo();
    await runCli(dir, ["init", "--reset", "--yes", "--skip-install", "--tenancy-mode", "b2c"], { fetch: reset.fetch });
    expect(reset.calls[0].body.tenancy_mode).toBe("b2c");
    expect((await readEnvLocal(dir)).get("PONTIVE_TENANCY_MODE")).toBe("b2c");
  });

  it("never overwrites a PONTIVE_ line already in .env.local", async () => {
    const dir = tempProject({ ...NEXT, ".env.local": "PONTIVE_SESSION_SECRET=mine-mine-mine-mine-mine-mine-mine\n" });
    const { fetch } = api();
    const { result } = await runCli(dir, ["init", "--skip-install"], { fetch });
    expect((await readEnvLocal(dir)).get("PONTIVE_SESSION_SECRET")).toBe("mine-mine-mine-mine-mine-mine-mine");
    expect(result.env.kept).toEqual(["PONTIVE_SESSION_SECRET"]);
  });

  it("reuses the instance in keyless.json rather than provisioning another", async () => {
    const dir = tempProject(NEXT);
    const first = api();
    await runCli(dir, ["init", "--skip-install"], { fetch: first.fetch });
    const second = api();
    const { code, result } = await runCli(dir, ["init", "--skip-install"], { fetch: second.fetch });
    expect(code).toBe(0);
    expect(second.calls).toHaveLength(0);
    expect(result.instance).toMatchObject({ status: "reused", instance_id: "ins_01test" });
  });

  it("uses an instance already configured in .env.local", async () => {
    const dir = tempProject({ ...NEXT, ".env.local": "PONTIVE_ISSUER=https://acme.auth.us.pontive.com\n" });
    const { fetch, calls } = api();
    const { result } = await runCli(dir, ["init", "--skip-install"], { fetch });
    expect(calls).toHaveLength(0);
    expect(result.instance).toMatchObject({ status: "configured", issuer: "https://acme.auth.us.pontive.com" });
  });

  it("refuses an expired instance with exit 5 and never provisions over it", async () => {
    const dir = tempProject({
      ...NEXT,
      ".pontive/keyless.json": { instance_id: "ins_old", issuer: "https://o", app_id: "app_o", claim_token: "t", expires_at: "2026-11-01T00:00:00Z", region: "us" },
    });
    const { fetch, calls } = api();
    const { code, result } = await runCli(dir, ["init", "--skip-install"], { fetch });
    expect(code).toBe(5);
    expect(result).toMatchObject({ ok: false, error: { code: "instance_expired" } });
    expect(calls).toHaveLength(0);
  });

  it("--reset needs --yes in agent mode, then replaces the instance's lines", async () => {
    const dir = tempProject(NEXT);
    await runCli(dir, ["init", "--skip-install"], { fetch: api().fetch });
    const before = (await readEnvLocal(dir));

    const refused = await runCli(dir, ["init", "--reset", "--skip-install"], { fetch: api().fetch });
    expect(refused.code).toBe(2);
    expect(refused.result.error.code).toBe("canceled");

    const fresh = fakeFetch(async (call) => provisioned(call, { instance_id: "ins_02new", issuer: "https://new.example" }));
    const { code, result } = await runCli(dir, ["init", "--reset", "--yes", "--skip-install"], { fetch: fresh.fetch });
    expect(code).toBe(0);
    expect(result.instance).toMatchObject({ status: "provisioned", instance_id: "ins_02new" });
    const after = (await readEnvLocal(dir));
    expect(after.get("PONTIVE_INSTANCE_ID")).toBe("ins_02new");
    expect(after.get("PONTIVE_ISSUER")).toBe("https://new.example");
    expect(after.get("PONTIVE_SESSION_SECRET")).toBe(before.get("PONTIVE_SESSION_SECRET"));
    expect((await readKeyless(dir))?.instance_id).toBe("ins_02new");
  });

  it("asks before --reset in human mode", async () => {
    const dir = tempProject(NEXT);
    const { code } = await runCli(dir, ["init", "--reset", "--skip-install"], { env: {}, interactive: true, ask: async () => false, fetch: api().fetch });
    expect(code).toBe(2);
  });

  it("exits 3 with retry_after when rate limited, writing no instance", async () => {
    const dir = tempProject(NEXT);
    const { fetch } = fakeFetch(() => json(429, errorBody("unclaimed_instance_limit", "3 a day"), { "retry-after": "7200" }));
    const { code, result } = await runCli(dir, ["init", "--skip-install"], { fetch });
    expect(code).toBe(3);
    expect(result).toEqual({ ok: false, command: "init", error: { code: "unclaimed_instance_limit", message: "3 a day" }, retry_after: 7200 });
    expect(await readKeyless(dir)).toBeNull();
    expect(existsSync(join(dir, ".pontive/keyless.lock"))).toBe(false);
  });

  it("exits 1 when the install fails, before provisioning", async () => {
    const dir = tempProject(NEXT);
    const { fetch, calls } = api();
    const { code, result } = await runCli(dir, ["init"], { fetch, exec: async () => 1 });
    expect(code).toBe(1);
    expect(result.error.code).toBe("install_failed");
    expect(calls).toHaveLength(0);
  });

  it("writes the MCP config for the agent only with --yes, gitignored", async () => {
    const dir = tempProject(NEXT);
    const without = await runCli(dir, ["init", "--skip-install"], { fetch: api().fetch });
    expect(without.result.mcp).toMatchObject({ agent: "claude-code", written: false, reason: "needs --yes" });
    expect(existsSync(join(dir, ".mcp.json"))).toBe(false);

    const withYes = await runCli(dir, ["init", "--skip-install", "--yes"], { fetch: api().fetch });
    expect(withYes.result.mcp).toEqual({ agent: "claude-code", written: true, file: ".mcp.json", url: "https://mcp.pontive.com/mcp" });
    expectNoSecrets(withYes.all);
    const config = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8"));
    expect(config.mcpServers.pontive).toEqual({
      type: "http",
      url: "https://mcp.pontive.com/mcp",
      headers: { Authorization: `Bearer ${SECRETS.secret_key}` },
    });
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".mcp.json");
  });

  it("is plain text, not JSON, in human mode", async () => {
    const dir = tempProject(NEXT);
    const { code, stdout, all } = await runCli(dir, ["init", "--skip-install"], { env: {}, fetch: api().fetch });
    expect(code).toBe(0);
    expect(stdout[0]).toContain("Unclaimed development instance. Pontive deletes it on 9 Dec 2026");
    expect(stdout[0]).toContain("npx pontive claim");
    expectNoSecrets(all);
  });
});
