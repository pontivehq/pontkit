import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { guide } from "@pontive/quickstarts";
import { describe, expect, it } from "vitest";
import { readEnvLocal, readKeyless } from "../project/files";
import { SECRETS, errorBody, expectNoSecrets, fakeFetch, json, provisioned, runCli, tempProject, type Call } from "../testing";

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
      app: { type: "web", redirect_uris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] },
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

  it("writes a FastAPI project's guide, installing into its virtual environment", async () => {
    const dir = tempProject({ "requirements.txt": "fastapi\n", ".venv/bin/python": "" });
    const { fetch, calls } = api();
    const execs: string[][] = [];
    const { code, result } = await runCli(dir, ["init"], { fetch, exec: async (cmd, args) => (execs.push([cmd, ...args]), 0) });

    expect(code).toBe(0);
    expect(execs).toEqual([[join(dir, ".venv/bin/python"), "-m", "pip", "install", "fastapi[standard]", "pontive[fastapi]", "python-dotenv"]]);
    expect(readFileSync(join(dir, "main.py"), "utf8")).toBe(guide("fastapi")!.steps[0].content);
    expect(calls[0].body.app).toEqual({ type: "web", redirect_uris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] });
    expect(Object.fromEntries(await readEnvLocal(dir))).toMatchObject({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_CLIENT_ID: "app_01test",
      PONTIVE_CLIENT_SECRET: SECRETS.client_secret,
      PONTIVE_SESSION_SECRET: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(result).toMatchObject({ ok: true, framework: "fastapi", guide: "fastapi", installed: ["fastapi[standard]", "pontive[fastapi]", "python-dotenv"], files: { written: ["main.py"], skipped: [] } });
    expect(result.next_steps).toContain("Start it with `fastapi dev main.py --port 3000`, and open http://localhost:3000.");
  });

  it("leaves pip outside a virtual environment to the developer, saying how", async () => {
    const dir = tempProject({ "requirements.txt": "flask\n" });
    const execs: string[][] = [];
    const { result } = await runCli(dir, ["init"], { fetch: api().fetch, exec: async (cmd, args) => (execs.push([cmd, ...args]), 0) });
    expect(execs).toEqual([]);
    expect(result.installed).toEqual([]);
    expect(result.next_steps[0]).toBe(`Install in your virtual environment: ${guide("flask")!.install.join(" && ")}`);
    expect(existsSync(join(dir, "app.py"))).toBe(true);
  });

  it("writes a Go module's guide and adds the SDK with go get", async () => {
    const dir = tempProject({ "go.mod": "module github.com/acme/notes\n" });
    const execs: string[][] = [];
    const { code, result } = await runCli(dir, ["init"], { fetch: api().fetch, exec: async (cmd, args) => (execs.push([cmd, ...args]), 0) });
    expect(code).toBe(0);
    expect(execs).toEqual([["go", "get", "github.com/pontivehq/pontive-go/serverauth"]]);
    expect(readFileSync(join(dir, "main.go"), "utf8")).toBe(guide("go")!.steps[0].content);
    expect(result).toMatchObject({ framework: "go", guide: "go", files: { written: ["main.go"] } });
  });

  it("replaces a file of yours only when you agree: asked in a terminal, --yes for an agent", async () => {
    const page = guide("nextjs")!.steps.find((s) => s.path === "app/page.tsx")!.content;

    const agent = tempProject({ ...NEXT, "app/page.tsx": "// mine\n" });
    const asAgent = await runCli(agent, ["init", "--skip-install"], { fetch: api().fetch });
    expect(readFileSync(join(agent, "app/page.tsx"), "utf8")).toBe("// mine\n");
    expect(asAgent.result.files.skipped).toContainEqual(expect.objectContaining({ path: "app/page.tsx", reason: "would overwrite your file" }));
    expect(asAgent.result.next_steps.join("\n")).toContain("pass --yes, to replace it with the guide's");
    // The page it kept has no way to sign in: say where that is, after how to start the app.
    const signIn = "http://localhost:3000/api/auth/login";
    expect(asAgent.result.sign_in_url).toBe(signIn);
    const start = asAgent.result.next_steps.findIndex((s: string) => s.startsWith("Start it with"));
    expect(asAgent.result.next_steps[start + 1]).toBe(`Sign in at ${signIn}: your home page was kept, without the guide's sign-in link.`);

    const questions: string[] = [];
    const declined = tempProject({ ...NEXT, "app/page.tsx": "// mine\n" });
    const asHuman = await runCli(declined, ["init", "--skip-install", "--no-mcp"], { env: {}, interactive: true, ask: async (q) => (questions.push(q), false), fetch: api().fetch });
    expect(asHuman.stdout[0]).toContain(`Sign in at ${signIn}`);
    expect(questions).toEqual(["Replace app/page.tsx with the guide's? Yours is overwritten."]);
    expect(readFileSync(join(declined, "app/page.tsx"), "utf8")).toBe("// mine\n");

    const agreed = tempProject({ ...NEXT, "app/page.tsx": "// mine\n" });
    const replaced = await runCli(agreed, ["init", "--skip-install", "--no-mcp"], { env: {}, interactive: true, ask: async () => true, fetch: api().fetch });
    expect(replaced.stdout[0]).not.toContain("Sign in at");
    expect(readFileSync(join(agreed, "app/page.tsx"), "utf8")).toBe(page);
  });

  it("refuses options that don't go together, before anything is written", async () => {
    const dir = tempProject({ "go.mod": "module example.com/notes\n" });
    for (const args of [["--api", "--calls-api", "go"], ["--calls-api", "rails"], ["--framework", "rails"], ["--reset", "--instance", ".."], ["--sign-in", "sideways"], ["--api", "--sign-in", "hosted"]]) {
      const { code, result } = await runCli(dir, ["init", ...args], { fetch: api().fetch });
      expect(code).toBe(1);
      expect(result.error.code).toBe("invalid_arguments");
    }
    expect(readdirSync(dir)).toEqual(["go.mod"]);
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

/** Pontive's management API for an instance's secret key: apps, their client secrets and registered APIs. */
function management(state: { apis: string[]; apps: number }) {
  return (call: Call): Response | undefined => {
    if (call.method === "POST" && call.path === "/v1/apis") {
      if (state.apis.includes(call.body.identifier)) return json(409, errorBody("api_identifier_taken"));
      state.apis.push(call.body.identifier);
      return json(201, { id: `api_${state.apis.length}`, identifier: call.body.identifier });
    }
    if (call.method === "GET" && call.path === "/v1/apis") {
      return json(200, { object: "list", data: state.apis.map((identifier, i) => ({ id: `api_${i + 1}`, identifier })), pagination: { has_more: false } });
    }
    if (call.method === "POST" && call.path === "/v1/apps") return json(201, { id: `app_0${++state.apps}join`, name: call.body.name, type: call.body.type });
    if (call.method === "POST" && /^\/v1\/apps\/[^/]+\/client-secrets$/.test(call.path)) return json(201, { id: "cs_1", secret: JOINED_SECRET });
    return undefined;
  };
}

const JOINED_SECRET = "joined-client-secret-0123456789abcdef";

function platform() {
  const state = { apis: [] as string[], apps: 0 };
  const answer = management(state);
  return {
    state,
    ...fakeFetch((call) => {
      if (call.method === "POST" && call.path === "/v1/unclaimed-instances") return provisioned(call);
      return answer(call) ?? json(404, errorBody("not_found"));
    }),
  };
}

describe("pontive init, an app and its API in two folders (pontive-spec 61 D11)", () => {
  it("--api sets up an API: no app's variables, the API registered with read and write, its identifier in .env.local", async () => {
    const dir = tempProject({ "go.mod": "module example.com/notes-api\n" });
    const { fetch, calls } = platform();
    const { code, result } = await runCli(dir, ["init", "--api", "--skip-install"], { fetch });

    expect(code).toBe(0);
    expect(calls[0].body).not.toHaveProperty("app");
    const register = calls.find((c) => c.path === "/v1/apis")!;
    expect(register.headers.authorization).toBe(`Bearer ${SECRETS.secret_key}`);
    expect(register.body).toEqual({
      name: "Notes API",
      identifier: "api://notes",
      scopes: [
        { key: "read", description: "Read Notes data", origin: "manual", tools: [] },
        { key: "write", description: "Change Notes data", origin: "manual", tools: [] },
      ],
      client_access: "all",
    });
    expect(readFileSync(join(dir, "main.go"), "utf8")).toBe(guide("go-api")!.steps[0].content);
    expect(Object.fromEntries(await readEnvLocal(dir))).toEqual({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_SECRET_KEY: SECRETS.secret_key,
      PONTIVE_INSTANCE_ID: "ins_01test",
      PONTIVE_API_IDENTIFIER: "api://notes",
    });
    expect(result).toMatchObject({ guide: "go-api", api: { identifier: "api://notes", created: true }, instance: { status: "provisioned" } });
    expect(result.instance).not.toHaveProperty("app_id");
    expect(result.next_steps.join("\n")).toContain("npx pontive@latest init --calls-api go --instance ../");
  });

  it("the app's folder joins the API's: its own app on that instance, the API's identifier and URL, and nothing provisioned", async () => {
    const root = tempProject({ "notes-api/go.mod": "module example.com/notes-api\n", "notes-web/requirements.txt": "flask\n" });
    const { fetch, calls, state } = platform();
    await runCli(join(root, "notes-api"), ["init", "--api", "--skip-install"], { fetch });
    calls.length = 0;

    const app = join(root, "notes-web");
    const { code, result, all } = await runCli(app, ["init", "--calls-api", "go", "--instance", "../notes-api", "--skip-install"], { fetch });

    expect(code).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/apps", "POST /v1/apps/app_01join/client-secrets", "POST /v1/apis", "GET /v1/apis"]);
    expect(calls[0].body).toEqual({
      name: "Notes Web",
      type: "web",
      redirect_uris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"],
      post_logout_redirect_uris: ["http://localhost/", "http://127.0.0.1/"],
    });
    expect(calls[0].body).not.toHaveProperty("mode");
    expect(state.apis).toEqual(["api://notes"]);
    expect(Object.fromEntries(await readEnvLocal(app))).toEqual({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_INSTANCE_ID: "ins_01test",
      PONTIVE_CLIENT_ID: "app_01join",
      PONTIVE_CLIENT_SECRET: JOINED_SECRET,
      PONTIVE_SESSION_SECRET: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      PONTIVE_API_IDENTIFIER: "api://notes",
      API_URL: "http://localhost:4000",
    });
    expect(await readKeyless(app)).toBeNull();
    expect(readFileSync(join(app, "app.py"), "utf8")).toBe(guide("flask", { callsApi: true })!.steps[0].content);
    expect(result).toMatchObject({ guide: "flask", instance: { status: "joined", from: "../notes-api", instance_id: "ins_01test", app_id: "app_01join" }, api: { identifier: "api://notes", created: false } });
    expect(result.mcp).toBeNull();
    // The API is the folder it joined: no step to set one up.
    expect(result.next_steps.join("\n")).not.toContain("Set up your API");
    expectNoSecrets(all);
    expect(all).not.toContain(JOINED_SECRET);
  });

  it("the app's folder first, then the API's: the API takes the identifier the app signs in for", async () => {
    const root = tempProject({ "acme/package.json": { name: "acme", dependencies: { express: "5" } }, "acme-api/requirements.txt": "fastapi\n" });
    const { fetch, state } = platform();
    const first = await runCli(join(root, "acme"), ["init", "--calls-api", "fastapi", "--skip-install"], { fetch });
    expect(first.result.api).toEqual({ identifier: "api://acme", created: true });
    expect((await readEnvLocal(join(root, "acme"))).get("API_URL")).toBe("http://localhost:4000");
    expect(first.result.next_steps.join("\n")).toContain("npx pontive@latest init --framework fastapi --api --instance ../acme");

    const second = await runCli(join(root, "acme-api"), ["init", "--framework", "fastapi-api", "--instance", "../acme", "--skip-install"], { fetch });
    expect(second.code).toBe(0);
    expect(second.result).toMatchObject({ guide: "fastapi-api", instance: { status: "joined", from: "../acme" }, api: { identifier: "api://acme", created: false } });
    expect(second.result.next_steps.join("\n")).not.toContain("--calls-api");
    expect(state.apps).toBe(0);
    expect(Object.fromEntries(await readEnvLocal(join(root, "acme-api")))).toEqual({
      PONTIVE_ISSUER: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
      PONTIVE_INSTANCE_ID: "ins_01test",
      PONTIVE_API_IDENTIFIER: "api://acme",
    });
  });

  it("a Nuxt app keeps its keys in .env, the only file Nuxt loads, and calls its API on NUXT_API_URL; the API's folder reads them there", async () => {
    const root = tempProject({
      "acme/package.json": { name: "acme", dependencies: { nuxt: "^4.4.2", vue: "^3.5.30", "vue-router": "^5.0.4" } },
      "acme/.gitignore": "node_modules\n",
      "acme-api/go.mod": "module example.com/acme-api\n",
    });
    const { fetch } = platform();
    const web = join(root, "acme");
    const first = await runCli(web, ["init", "--calls-api", "go", "--skip-install"], { fetch });
    expect(first.code).toBe(0);
    expect(first.result).toMatchObject({ framework: "nuxt", guide: "nuxt", api: { identifier: "api://acme", created: true } });
    expect(existsSync(join(web, ".env.local"))).toBe(false);
    const env = await readEnvLocal(web, ".env");
    expect([...env.keys()]).toEqual(expect.arrayContaining(["PONTIVE_ISSUER", "PONTIVE_CLIENT_ID", "PONTIVE_CLIENT_SECRET", "PONTIVE_SESSION_SECRET", "PONTIVE_API_IDENTIFIER"]));
    expect(env.get("NUXT_API_URL")).toBe("http://localhost:4000");
    expect(env.has("API_URL")).toBe(false);
    expect(readFileSync(join(web, ".gitignore"), "utf8")).toContain(".env\n.pontive/\n");
    expect(first.result.next_steps.join("\n")).toContain("this app calls it on NUXT_API_URL");

    const second = await runCli(join(root, "acme-api"), ["init", "--api", "--instance", "../acme", "--skip-install"], { fetch });
    expect(second.code).toBe(0);
    expect(second.result).toMatchObject({ instance: { status: "joined", from: "../acme" }, api: { identifier: "api://acme", created: false } });
    expect((await readEnvLocal(join(root, "acme-api"))).get("PONTIVE_API_IDENTIFIER")).toBe("api://acme");
  });

  it("finds a parent folder's instance on its own", async () => {
    const root = tempProject({ "go.mod": "module example.com/acme\n", "api/go.mod": "module example.com/acme-api\n" });
    const { fetch } = platform();
    await runCli(root, ["init", "--skip-install"], { fetch });

    const { code, result } = await runCli(join(root, "api"), ["init", "--api", "--skip-install"], { fetch });
    expect(code).toBe(0);
    expect(result.instance).toMatchObject({ status: "joined", from: "..", instance_id: "ins_01test" });
    expect(result.api).toEqual({ identifier: "api://acme", created: true });
  });

  it("refuses a folder with no instance, an expired one, and another instance than this folder's own", async () => {
    const root = tempProject({
      "empty/go.mod": "module example.com/empty\n",
      "old/.env.local": "PONTIVE_ISSUER=https://old\nPONTIVE_SECRET_KEY=pontive_sk_sandbox_us_old\n",
      "old/.pontive/keyless.json": { instance_id: "ins_old", issuer: "https://old", app_id: "a", claim_token: "t", expires_at: "2026-11-01T00:00:00Z", region: "us" },
      "other/.env.local": "PONTIVE_ISSUER=https://other\nPONTIVE_SECRET_KEY=pontive_sk_sandbox_us_other\nPONTIVE_INSTANCE_ID=ins_other\n",
      "app/go.mod": "module example.com/app\n",
      "app/.env.local": "PONTIVE_ISSUER=https://mine\nPONTIVE_INSTANCE_ID=ins_mine\n",
      "api/go.mod": "module example.com/api\n",
    });
    const run = (dir: string, ...args: string[]) => runCli(join(root, dir), ["init", "--skip-install", ...args], { fetch: platform().fetch });

    expect((await run("api", "--api", "--instance", "../empty")).result.error.code).toBe("instance_not_found");
    const expired = await run("api", "--api", "--instance", "../old");
    expect(expired.code).toBe(5);
    expect(expired.result.error.code).toBe("instance_expired");
    expect((await run("app", "--calls-api", "go", "--instance", "../other")).result.error.code).toBe("invalid_arguments");
  });
});
