import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createServerAuth, resetKeylessState, watchForRefusal } from "./auth";
import { generateSessionSecret, KEYLESS_FILE, KeylessInstanceGoneError, parseEnvFile, type KeylessRecord } from "./keyless";

const API = "https://api.pontive.com";
const ISSUER = "https://notes-k3x9-dev.auth.us.pontive.dev";
const DAY = 24 * 60 * 60 * 1000;
const PONTIVE_VARS = [
  "PONTIVE_ISSUER",
  "PONTIVE_CLIENT_ID",
  "PONTIVE_CLIENT_SECRET",
  "PONTIVE_SESSION_SECRET",
  "PONTIVE_SECRET_KEY",
  "PONTIVE_INSTANCE_ID",
  "PONTIVE_KEYLESS",
  "PONTIVE_REGION",
  "PONTIVE_API_URL",
  "PONTIVE_PROXY_HOPS",
  "PONTIVE_TENANCY_MODE",
];

let dir: string;
const logger = { warn: vi.fn() };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pontkit-auth-"));
  // Empty, not unset: keyless mode fills empty process.env entries, and unstubAllEnvs restores them.
  for (const name of PONTIVE_VARS) vi.stubEnv(name, "");
  logger.warn.mockReset();
  resetKeylessState();
  // No test reaches the network: what the issuer is not faked to answer is a 404.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

/** The provisioning API and the claim-link route, plus whatever else answers 404. */
function fakeApi(opts: { claimStatus?: number } = {}) {
  const calls: { url: string; method: string; headers: Headers; body?: unknown }[] = [];
  const instance = {
    object: "unclaimed_instance",
    instance_id: "ins_01auth",
    project_id: "proj_01auth",
    name: "Untitled app",
    region: "us",
    environment: "sandbox",
    tenancy_mode: "b2c",
    issuer: ISSUER,
    app_id: "app_01auth",
    client_secret: `csk_sandbox_${generateSessionSecret()}`,
    secret_key: `pontive_sk_sandbox_us_${generateSessionSecret()}`,
    secret_key_id: "apikey_01auth",
    claim_token: `pontive_ct_${generateSessionSecret()}`,
    expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === `${API}/v1/unclaimed-instances`) return Response.json(instance, { status: 201 });
    if (url === `${API}/v1/unclaimed-instances/ins_01auth/claim-links`) {
      if (opts.claimStatus === 409) return Response.json({ error: { code: "instance_claimed", message: "claimed" } }, { status: 409 });
      return Response.json({ object: "claim_link", url: "https://app.pontive.com/claim/ins_01auth#code=abc", expires_at: "x" }, { status: 201 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl, instance };
}

describe("the environment fallback (spec 47 §6.1)", () => {
  it("fills what the app leaves out from PONTIVE_*, and what it passes wins", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_env");
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "csk_env");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "s".repeat(40));

    expect(await createServerAuth({}, { projectDir: dir }).providerProps()).toEqual({
      appId: "app_env",
      domain: "/api/auth",
      mode: "server",
      signinUrl: "/login",
      signupUrl: "/signup",
      // The signed-in widgets' auth domain and the scopes the setup hints name (pontive-spec 52 §15.3).
      issuer: ISSUER,
      scope: "openid email profile pontive:me:read pontive:me:manage",
    });
    expect((await createServerAuth({ clientId: "app_passed" }, { projectDir: dir }).providerProps()).appId).toBe("app_passed");
  });

  it("without a client secret the provider gets the auth proxy's path", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_env");
    expect(await createServerAuth({}, { projectDir: dir }).providerProps()).toEqual({ appId: "app_env", domain: "/__pontive" });
  });

  it("with a client secret the provider gets server mode, its frontend API through the SDK's route (pontive-spec 52)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_env");
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "csk_env");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "s".repeat(40));

    expect(
      await createServerAuth(
        { authPath: "/auth/", basePath: "/auth/session/", signInPath: "/sign-in", signUpPath: "/sign-up" },
        { projectDir: dir },
      ).providerProps(),
    ).toEqual({
      appId: "app_env",
      domain: "/auth/session",
      mode: "server",
      // The pages whose flow the middleware starts with the page load (pontive-spec 52 §14.3).
      signinUrl: "/sign-in",
      signupUrl: "/sign-up",
      issuer: ISSUER,
      scope: "openid email profile pontive:me:read pontive:me:manage",
    });
  });

  it("takes proxyHops from PONTIVE_PROXY_HOPS, and what the app passes wins (pontive-spec 52 §14.4)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_env");
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "csk_env");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "s".repeat(40));
    vi.stubEnv("PONTIVE_PROXY_HOPS", "2");

    const vouchedFor = async (config: Parameters<typeof createServerAuth>[0]) => {
      let address: string | null = null;
      const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        address = new Headers(init?.headers).get("x-pontive-client-ip");
        return Response.json({});
      }) as typeof fetch;
      await createServerAuth({ ...config, fetch: fetchImpl }, { projectDir: dir }).handle(
        new Request("https://app.example/api/auth/v1/frontend/instance", { headers: { "x-forwarded-for": "203.0.113.7, 130.176.1.2" } }),
      );
      return address;
    };

    expect(await vouchedFor({})).toBe("203.0.113.7");
    expect(await vouchedFor({ proxyHops: 1 })).toBe("130.176.1.2");

    vi.stubEnv("PONTIVE_PROXY_HOPS", "two");
    expect(() => createServerAuth({}, { projectDir: dir })).toThrow(/proxyHops must be a whole number.*PONTIVE_PROXY_HOPS/);
  });

  it("outside development a missing issuer is the usual error, never keyless mode", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createServerAuth({ clientId: "app_1" }, { projectDir: dir })).toThrow(/issuer is required/);
    vi.stubEnv("NODE_ENV", "test");
    expect(() => createServerAuth({}, { projectDir: dir })).toThrow(/issuer is required \(pass it, or set PONTIVE_ISSUER\)/);
  });

  it("PONTIVE_KEYLESS=0 turns keyless mode off in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PONTIVE_KEYLESS", "0");
    expect(() => createServerAuth({}, { projectDir: dir })).toThrow(/issuer is required/);
  });
});

describe("providerProps and the instance's runtime config (pontive-spec 52 §14.5, C1)", () => {
  const BODY = { pontkit_version: "1.131.0", branding: { show_watermark: true }, unclaimed: null };

  function issuerServing(body: unknown, init: ResponseInit = {}) {
    const asked: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url === `${ISSUER}/v1/frontend/runtime-config`) {
        return new Response(JSON.stringify(body), { headers: { "cache-control": "public, max-age=60, stale-while-revalidate=300" }, ...init });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { asked, fetchImpl };
  }

  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_env");
  });

  it("gives the page the issuer's answer, for the URL the widgets read it at under the SDK's route", async () => {
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "csk_env");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "s".repeat(40));
    const { asked, fetchImpl } = issuerServing(BODY);
    const auth = createServerAuth({ fetch: fetchImpl }, { projectDir: dir });

    expect((await auth.providerProps()).runtimeConfig).toEqual({ url: "/api/auth/v1/frontend/runtime-config", body: BODY });
    // Kept: the next page asks nothing.
    expect((await auth.providerProps()).runtimeConfig?.body).toEqual(BODY);
    expect(asked).toEqual([`${ISSUER}/v1/frontend/runtime-config`]);
  });

  it("in browser mode, for the URL under the auth proxy", async () => {
    const { fetchImpl } = issuerServing(BODY);
    const props = await createServerAuth({ fetch: fetchImpl }, { projectDir: dir }).providerProps();

    expect(props).toEqual({ appId: "app_env", domain: "/__pontive", runtimeConfig: { url: "/__pontive/v1/frontend/runtime-config", body: BODY } });
  });

  it("leaves it out when the issuer doesn't answer with one, and the page asks for it as before", async () => {
    for (const { body, init } of [
      { body: { error: { code: "instance_unavailable" } }, init: { status: 403 } },
      { body: ["not", "an", "object"], init: {} },
    ]) {
      const { fetchImpl } = issuerServing(body, init);
      expect(await createServerAuth({ fetch: fetchImpl }, { projectDir: dir }).providerProps()).toEqual({ appId: "app_env", domain: "/__pontive" });
    }
  });
});

describe("keyless mode (spec 47 §6.2)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
  });

  it("creates the instance on first use, writes the files, and uses the values at once", async () => {
    const { calls, fetchImpl, instance } = fakeApi();
    const auth = createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir, clientName: "@pontive/nextjs" });
    // Nothing until first use.
    expect(calls).toHaveLength(0);

    expect(await auth.providerProps()).toEqual({
      appId: instance.app_id,
      domain: "/api/auth",
      claimUrl: "/api/auth/claim",
      mode: "server",
      signinUrl: "/login",
      signupUrl: "/signup",
      issuer: ISSUER,
      scope: "openid email profile pontive:me:read pontive:me:manage",
    });
    // The instance, then its runtime config for the page (pontive-spec 52 §14.5), which this fake doesn't serve.
    expect(calls.map((c) => c.url)).toEqual([`${API}/v1/unclaimed-instances`, `${ISSUER}/v1/frontend/runtime-config`]);
    const body = calls[0]!.body as { app: unknown; client: { name: string; version: string } };
    expect(body.app).toEqual({ type: "web", redirect_uris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] });
    expect(body.client).toEqual({ name: "@pontive/nextjs", version: "0.0.0-test" });

    const env = parseEnvFile(await readFile(join(dir, ".env.local"), "utf8"));
    expect(env.get("PONTIVE_ISSUER")).toBe(ISSUER);
    expect(env.get("PONTIVE_CLIENT_SECRET")).toBe(instance.client_secret);
    expect(process.env.PONTIVE_SECRET_KEY).toBe(instance.secret_key);
    expect(process.env.PONTIVE_CLIENT_ID).toBe(instance.app_id);

    // One boxed message, with no secret in it.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0]![0]);
    expect(message).toContain("ins_01auth");
    for (const secret of [instance.client_secret, instance.secret_key, instance.claim_token]) expect(message).not.toContain(secret);

    // A second auth in the same process (another module graph) creates nothing.
    await createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir }).providerProps();
    expect(calls.filter((c) => c.url === `${API}/v1/unclaimed-instances`)).toHaveLength(1);
    // The confidential mode is on: the login route redirects to the issuer (whose discovery 404s here).
    expect(await auth.getSession(null)).toBeNull();
  });

  it("provisions in the tenancy mode the config names, else PONTIVE_TENANCY_MODE, else the API's b2c (pontive-spec 54 §3 point 16)", async () => {
    const asked = async (config: { tenancyMode?: "b2b" | "b2c" }, envMode?: string) => {
      resetKeylessState();
      await rm(join(dir, KEYLESS_FILE), { force: true });
      await rm(join(dir, ".env.local"), { force: true });
      vi.stubEnv("PONTIVE_TENANCY_MODE", envMode ?? "");
      for (const name of ["PONTIVE_ISSUER", "PONTIVE_CLIENT_ID", "PONTIVE_CLIENT_SECRET", "PONTIVE_SECRET_KEY", "PONTIVE_INSTANCE_ID"]) vi.stubEnv(name, "");
      const { calls, fetchImpl } = fakeApi();
      await createServerAuth({ fetch: fetchImpl, logger, ...config }, { projectDir: dir }).providerProps();
      return (calls[0]!.body as { tenancy_mode?: string }).tenancy_mode;
    };

    expect(await asked({})).toBeUndefined();
    expect(await asked({}, "b2b")).toBe("b2b");
    expect(await asked({ tenancyMode: "b2c" }, "b2b")).toBe("b2c");
    expect(await asked({ tenancyMode: "b2b" })).toBe("b2b");
  });

  it("refuses a tenancy mode that is neither b2b nor b2c, provisioning nothing", () => {
    vi.stubEnv("PONTIVE_TENANCY_MODE", "B2B ");
    const { calls, fetchImpl } = fakeApi();
    expect(() => createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir })).toThrow(/tenancyMode must be b2b or b2c.*PONTIVE_TENANCY_MODE/);
    expect(calls).toHaveLength(0);
  });

  it("the claim route mints a claim link with the token from keyless.json and redirects to it", async () => {
    const { calls, fetchImpl, instance } = fakeApi();
    const auth = createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir });
    const response = await auth.handle(new Request("http://localhost:3000/api/auth/claim"));
    expect(response!.status).toBe(302);
    expect(response!.headers.get("location")).toBe("https://app.pontive.com/claim/ins_01auth#code=abc");
    const mint = calls.find(c => c.url.endsWith("/claim-links"))!;
    expect(mint.headers.get("x-pontive-claim-token")).toBe(instance.claim_token);
    expect(response!.headers.get("location")).not.toContain(instance.claim_token);
  });

  it("an instance claimed elsewhere answers 409 from the claim route", async () => {
    const { fetchImpl } = fakeApi({ claimStatus: 409 });
    const auth = createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir });
    const response = await auth.handle(new Request("http://localhost:3000/api/auth/claim"));
    expect(response!.status).toBe(409);
    expect(await response!.text()).toMatch(/already been claimed/);
  });

  it("an expired keyless.json stops with what to do, and never provisions another", async () => {
    const expired: KeylessRecord = {
      instance_id: "ins_gone",
      issuer: ISSUER,
      app_id: "app_gone",
      claim_token: "pontive_ct_gone",
      expires_at: new Date(Date.now() - DAY).toISOString(),
      region: "us",
    };
    await mkdir(join(dir, ".pontive"), { recursive: true });
    await writeFile(join(dir, KEYLESS_FILE), JSON.stringify(expired), "utf8");
    const { calls, fetchImpl } = fakeApi();
    const auth = createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir });

    await expect(auth.providerProps()).rejects.toBeInstanceOf(KeylessInstanceGoneError);
    await expect(auth.getSession(null)).rejects.toThrow(/npx pontive init --reset/);
    expect(calls).toHaveLength(0);
  });

  it("after the restart, with the issuer from .env.local, the claim route stays while keyless.json matches", async () => {
    const record: KeylessRecord = {
      instance_id: "ins_01auth",
      issuer: ISSUER,
      app_id: "app_01auth",
      claim_token: `pontive_ct_${generateSessionSecret()}`,
      expires_at: new Date(Date.now() + 3 * DAY).toISOString(),
      region: "us",
    };
    await mkdir(join(dir, ".pontive"), { recursive: true });
    await writeFile(join(dir, KEYLESS_FILE), JSON.stringify(record), "utf8");
    vi.stubEnv("PONTIVE_ISSUER", ISSUER);
    vi.stubEnv("PONTIVE_CLIENT_ID", "app_01auth");
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "csk_x");
    vi.stubEnv("PONTIVE_SESSION_SECRET", generateSessionSecret());
    const { fetchImpl } = fakeApi();

    const auth = createServerAuth({ fetch: fetchImpl, logger }, { projectDir: dir });
    expect((await auth.providerProps()).claimUrl).toBe("/api/auth/claim");
    expect((await auth.handle(new Request("http://localhost:3000/api/auth/claim")))!.status).toBe(302);

    // Another instance's keyless.json is not this app's: no claim route.
    const other = createServerAuth({ fetch: fetchImpl, logger, issuer: "https://other-dev.auth.us.pontive.dev" }, { projectDir: dir });
    expect((await other.providerProps()).claimUrl).toBeUndefined();
    expect(await other.handle(new Request("http://localhost:3000/api/auth/claim"))).toBeNull();
  });

  it("a 401 from the instance is reported once, saying to reset, and nothing is provisioned", async () => {
    const record: KeylessRecord = {
      instance_id: "ins_01auth",
      issuer: ISSUER,
      app_id: "app_01auth",
      expires_at: new Date(Date.now() + 3 * DAY).toISOString(),
      region: "us",
    };
    const calls: string[] = [];
    const base = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return String(input).startsWith(ISSUER) ? Response.json({ error: "invalid_client" }, { status: 401 }) : new Response("ok");
    }) as typeof fetch;
    const watched = watchForRefusal(base, record, logger);
    expect((await watched(`${ISSUER}/oauth2/token`, { method: "POST" })).status).toBe(401);
    await watched(`${ISSUER}/oauth2/token`, { method: "POST" });
    await watched("https://elsewhere.example/x");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0]![0])).toMatch(/refused its credentials \(401\).*npx pontive init --reset/);
    expect(calls.some(url => url.includes("/v1/unclaimed-instances"))).toBe(false);
  });
});
