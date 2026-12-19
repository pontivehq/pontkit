import { mkdtemp, readFile, rm, stat, utimes, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendEnvLocal,
  claimLinkFor,
  createUnclaimedInstance,
  ensureGitignore,
  readEnvLocal,
  ensureKeylessInstance,
  generateSessionSecret,
  KEYLESS_FILE,
  KEYLESS_LOCK,
  KeylessInstanceGoneError,
  keylessMessage,
  loopbackCallbacks,
  parseEnvFile,
  PontiveApiError,
  readKeylessRecord,
  withKeylessLock,
  type KeylessRecord,
} from "./keyless";

const API = "https://api.pontive.test";
const DAY = 24 * 60 * 60 * 1000;

/** What a provisioning answers; the secrets are generated per test, never fixed values. */
function instanceBody(overrides: Record<string, unknown> = {}) {
  return {
    object: "unclaimed_instance",
    instance_id: "ins_01test",
    project_id: "proj_01test",
    name: "Untitled app",
    region: "eu",
    environment: "sandbox",
    tenancy_mode: "b2c",
    issuer: "https://untitled-app-k3x9-dev.auth.eu.pontive.dev",
    app_id: "app_01test",
    client_secret: `csk_sandbox_${generateSessionSecret()}`,
    secret_key: `pontive_sk_sandbox_eu_${generateSessionSecret()}`,
    secret_key_id: "apikey_01test",
    claim_token: `pontive_ct_${generateSessionSecret()}`,
    expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
    limits_url: "https://www.pontive.com/docs/unclaimed-instances#limits",
    ...overrides,
  };
}

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

function fakeApi(answer: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return answer(call, calls.length);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pontkit-keyless-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("createUnclaimedInstance", () => {
  it("posts the body with an idempotency key, and retries a 502 once with the same key", async () => {
    const body = instanceBody();
    const { calls, fetchImpl } = fakeApi((_, n) => (n === 1 ? new Response("bad gateway", { status: 502 }) : Response.json(body, { status: 201 })));
    const got = await createUnclaimedInstance(
      { app: { type: "web", redirect_uris: loopbackCallbacks() }, client: { name: "@pontive/nextjs", version: "1.2.3" } },
      { apiUrl: `${API}/`, fetch: fetchImpl },
    );
    expect(got.instance_id).toBe("ins_01test");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe(`${API}/v1/unclaimed-instances`);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("x-idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]!.headers.get("x-idempotency-key")).toBe(calls[0]!.headers.get("x-idempotency-key"));
    expect(calls[0]!.body).toEqual({
      app: { type: "web", redirect_uris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] },
      client: { name: "@pontive/nextjs", version: "1.2.3" },
    });
  });

  it("turns a refusal into a PontiveApiError with its code and Retry-After", async () => {
    const { fetchImpl } = fakeApi(() =>
      Response.json(
        { error: { type: "rate_limit_error", code: "unclaimed_instance_limit", message: "3 a day" } },
        { status: 429, headers: { "retry-after": "3600" } },
      ),
    );
    const err = await createUnclaimedInstance({}, { apiUrl: API, fetch: fetchImpl }).catch(e => e);
    expect(err).toBeInstanceOf(PontiveApiError);
    expect(err).toMatchObject({ status: 429, code: "unclaimed_instance_limit", retryAfter: 3600, message: "3 a day" });
  });
});

describe("ensureKeylessInstance", () => {
  const options = (fetchImpl: typeof fetch) => ({
    dir,
    apiUrl: API,
    fetch: fetchImpl,
    redirectUris: loopbackCallbacks("/api/auth"),
    client: { name: "@pontive/nextjs", version: "1.2.3" },
  });

  it("creates the instance and writes .env.local, keyless.json and .gitignore", async () => {
    const body = instanceBody();
    const { calls, fetchImpl } = fakeApi(() => Response.json(body, { status: 201 }));
    // The app's own lines stay, and a PONTIVE_* line already there is never overwritten.
    await writeFile(join(dir, ".env.local"), "DATABASE_URL=postgres://localhost/dev\nPONTIVE_INSTANCE_ID=mine", "utf8");
    await writeFile(join(dir, ".gitignore"), "node_modules\n.env*.local\n", "utf8");

    vi.stubEnv("PONTIVE_REGION", "eu");
    vi.stubEnv("PONTIVE_SESSION_SECRET", "");
    try {
      const got = await ensureKeylessInstance(options(fetchImpl));
      expect(got.created).toBe(true);
      expect((calls[0]!.body as { region?: string }).region).toBe("eu");
    } finally {
      vi.unstubAllEnvs();
    }

    const env = parseEnvFile(await readFile(join(dir, ".env.local"), "utf8"));
    expect(env.get("DATABASE_URL")).toBe("postgres://localhost/dev");
    expect(env.get("PONTIVE_INSTANCE_ID")).toBe("mine");
    expect(env.get("PONTIVE_ISSUER")).toBe(body.issuer);
    expect(env.get("PONTIVE_CLIENT_ID")).toBe(body.app_id);
    expect(env.get("PONTIVE_CLIENT_SECRET")).toBe(body.client_secret);
    expect(env.get("PONTIVE_SECRET_KEY")).toBe(body.secret_key);
    expect(env.get("PONTIVE_SESSION_SECRET")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The claim token is not an env variable: it lives in keyless.json only.
    expect([...env.values()]).not.toContain(body.claim_token);

    const record = JSON.parse(await readFile(join(dir, KEYLESS_FILE), "utf8"));
    expect(record).toEqual({
      instance_id: body.instance_id,
      issuer: body.issuer,
      app_id: body.app_id,
      claim_token: body.claim_token,
      expires_at: body.expires_at,
      region: "eu",
    });
    expect((await stat(join(dir, KEYLESS_FILE))).mode & 0o777).toBe(0o600);
    // .env*.local already covered .env.local; only .pontive/ was added.
    const gitignore = await readFile(join(dir, ".gitignore"), "utf8");
    expect(gitignore.startsWith("node_modules\n.env*.local\n")).toBe(true);
    expect(gitignore.split("\n").filter(l => l === ".env.local")).toHaveLength(0);
    expect(gitignore.split("\n")).toContain(".pontive/");
    // The lock is gone.
    await expect(stat(join(dir, KEYLESS_LOCK))).rejects.toThrow();
  });

  it("reuses a keyless.json that has not expired, with the secrets from .env.local", async () => {
    const body = instanceBody();
    const first = fakeApi(() => Response.json(body, { status: 201 }));
    await ensureKeylessInstance(options(first.fetchImpl));

    const again = fakeApi(() => Response.json(instanceBody(), { status: 201 }));
    vi.stubEnv("PONTIVE_CLIENT_SECRET", "");
    try {
      const got = await ensureKeylessInstance(options(again.fetchImpl));
      expect(again.calls).toHaveLength(0);
      expect(got.created).toBe(false);
      expect(got.record.instance_id).toBe(body.instance_id);
      expect(got.env.PONTIVE_CLIENT_SECRET).toBe(body.client_secret);
      expect(got.env.PONTIVE_ISSUER).toBe(body.issuer);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stops at an expired instance and never creates another over it", async () => {
    const expired: KeylessRecord = {
      instance_id: "ins_old",
      issuer: "https://old-dev.auth.us.pontive.dev",
      app_id: "app_old",
      claim_token: "pontive_ct_old",
      expires_at: new Date(Date.now() - 1000).toISOString(),
      region: "us",
    };
    await mkdir(join(dir, ".pontive"), { recursive: true });
    await writeFile(join(dir, KEYLESS_FILE), JSON.stringify(expired), "utf8");
    const { calls, fetchImpl } = fakeApi(() => Response.json(instanceBody(), { status: 201 }));

    const err = await ensureKeylessInstance(options(fetchImpl)).catch(e => e);
    expect(err).toBeInstanceOf(KeylessInstanceGoneError);
    expect(err.message).toContain("npx pontive init --reset");
    expect(err.message).not.toContain("pontive_ct_old");
    expect(calls).toHaveLength(0);

    // `pontive init --reset` replaces it.
    const got = await ensureKeylessInstance({ ...options(fetchImpl), reset: true });
    expect(got.created).toBe(true);
    expect((await readKeylessRecord(dir))!.instance_id).toBe("ins_01test");
  });

  it("two workers at once create one instance: the second waits on the lock and reuses it", async () => {
    const { calls, fetchImpl } = fakeApi(async () => {
      await new Promise(r => setTimeout(r, 50));
      return Response.json(instanceBody(), { status: 201 });
    });
    const [a, b] = await Promise.all([ensureKeylessInstance(options(fetchImpl)), ensureKeylessInstance(options(fetchImpl))]);
    expect(calls).toHaveLength(1);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.record.instance_id).toBe(b.record.instance_id);
    const env = await readFile(join(dir, ".env.local"), "utf8");
    expect(env.match(/^PONTIVE_ISSUER=/gm)).toHaveLength(1);
  });

  it("a failed provisioning writes nothing and releases the lock", async () => {
    const { fetchImpl } = fakeApi(() =>
      Response.json({ error: { code: "unclaimed_instances_unavailable", message: "later" } }, { status: 503, headers: { "retry-after": "60" } }),
    );
    await expect(ensureKeylessInstance(options(fetchImpl))).rejects.toMatchObject({ code: "unclaimed_instances_unavailable" });
    expect(await readKeylessRecord(dir)).toBeNull();
    await expect(stat(join(dir, ".env.local"))).rejects.toThrow();
    await expect(stat(join(dir, KEYLESS_LOCK))).rejects.toThrow();
  });
});

describe("the lock", () => {
  it("takes over a stale lock left by a crashed process", async () => {
    await mkdir(join(dir, ".pontive"), { recursive: true });
    await writeFile(join(dir, KEYLESS_LOCK), "{}", "utf8");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await utimes(join(dir, KEYLESS_LOCK), old, old);
    expect(await withKeylessLock(dir, async () => "ran", { staleMs: 1000 })).toBe("ran");
  });

  it("gives up on a live lock after the timeout", async () => {
    await mkdir(join(dir, ".pontive"), { recursive: true });
    await writeFile(join(dir, KEYLESS_LOCK), "{}", "utf8");
    await expect(withKeylessLock(dir, async () => "ran", { timeoutMs: 100, pollMs: 20 })).rejects.toThrow(/held by another process/);
  });
});

describe("the files", () => {
  it("appends to .env.local without overwriting, and reports what it skipped", async () => {
    await writeFile(join(dir, ".env.local"), "export PONTIVE_ISSUER=\"https://mine\" # mine\n", "utf8");
    const got = await appendEnvLocal(dir, { PONTIVE_ISSUER: "https://other", PONTIVE_CLIENT_ID: "app_1", PONTIVE_SECRET_KEY: undefined });
    expect(got).toEqual({ written: ["PONTIVE_CLIENT_ID"], skipped: ["PONTIVE_ISSUER"] });
    const env = parseEnvFile(await readFile(join(dir, ".env.local"), "utf8"));
    expect(env.get("PONTIVE_ISSUER")).toBe("https://mine");
    expect(env.get("PONTIVE_CLIENT_ID")).toBe("app_1");
  });

  it("reads and appends to the env file a framework loads instead, Nuxt's .env", async () => {
    await writeFile(join(dir, ".env"), "PONTIVE_ISSUER=https://mine\n", "utf8");
    const got = await appendEnvLocal(dir, { PONTIVE_ISSUER: "https://other", PONTIVE_CLIENT_ID: "app_1" }, { file: ".env" });
    expect(got).toEqual({ written: ["PONTIVE_CLIENT_ID"], skipped: ["PONTIVE_ISSUER"] });
    expect(Object.fromEntries(await readEnvLocal(dir, ".env"))).toEqual({ PONTIVE_ISSUER: "https://mine", PONTIVE_CLIENT_ID: "app_1" });
    expect((await readEnvLocal(dir)).size).toBe(0);
  });

  it("takes .env as ignored by .env or .env*, and adds it otherwise", async () => {
    await writeFile(join(dir, ".gitignore"), ".env*\n", "utf8");
    expect(await ensureGitignore(dir, [".env", ".pontive/"])).toEqual([".pontive/"]);
    await writeFile(join(dir, ".gitignore"), "*.local\n", "utf8");
    expect(await ensureGitignore(dir, [".env"])).toEqual([".env"]);
  });

  it("creates .gitignore when missing, and adds nothing twice", async () => {
    expect(await ensureGitignore(dir)).toEqual([".env.local", ".pontive/"]);
    expect(await ensureGitignore(dir)).toEqual([]);
    const lines = (await readFile(join(dir, ".gitignore"), "utf8")).split("\n");
    expect(lines).toContain(".env.local");
    expect(lines).toContain(".pontive/");
  });

  it("parses env files the way dev servers do", () => {
    const env = parseEnvFile("# c\nA=1\nexport B='two words'\nC=\"x#y\"\nD=plain # note\n\nnot a line\n");
    expect(Object.fromEntries(env)).toEqual({ A: "1", B: "two words", C: "x#y", D: "plain" });
  });
});

describe("claim links and the console message", () => {
  const record: KeylessRecord = {
    instance_id: "ins_01test",
    issuer: "https://x-dev.auth.us.pontive.dev",
    app_id: "app_1",
    claim_token: `pontive_ct_${generateSessionSecret()}`,
    expires_at: "2026-12-09T10:00:00Z",
    region: "us",
  };

  it("mints a claim link with the claim token in its header, never the URL", async () => {
    const { calls, fetchImpl } = fakeApi(() =>
      Response.json({ object: "claim_link", url: "https://app.pontive.com/claim/ins_01test#code=c", expires_at: "x" }, { status: 201 }),
    );
    const link = await claimLinkFor(record, { apiUrl: API, fetch: fetchImpl });
    expect(link.url).toBe("https://app.pontive.com/claim/ins_01test#code=c");
    expect(calls[0]!.url).toBe(`${API}/v1/unclaimed-instances/ins_01test/claim-links`);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.headers.get("x-pontive-claim-token")).toBe(record.claim_token);
    expect(calls[0]!.url).not.toContain(record.claim_token!);
  });

  it("a record without its claim token was claimed", async () => {
    const { claim_token: _token, ...claimed } = record;
    await expect(claimLinkFor(claimed)).rejects.toMatchObject({ status: 409, code: "instance_claimed" });
  });

  it("the boxed message names the instance and its date, and no secret", () => {
    const message = keylessMessage(record, { created: true });
    expect(message).toContain("ins_01test (us)");
    expect(message).toContain("Wed, 9 Dec 2026");
    expect(message).toContain("npx pontive claim");
    expect(message).not.toContain(record.claim_token!);
    const lines = message.split("\n");
    expect(new Set(lines.map(l => l.length)).size).toBe(1);
    expect(lines[0]!.startsWith("┌")).toBe(true);
  });
});
