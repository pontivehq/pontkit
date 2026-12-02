import { describe, expect, it } from "vitest";
import { readKeyless } from "../project/files";
import { SECRETS, errorBody, expectNoSecrets, fakeFetch, json, runCli, tempProject } from "../testing";

const KEYLESS = {
  instance_id: "inst_01test",
  issuer: "https://x.auth.eu.pontive.dev",
  app_id: "app_01test",
  claim_token: SECRETS.claim_token,
  expires_at: "2026-12-09T10:00:00Z",
  region: "eu",
};
const LINK = { object: "claim_link", url: "https://app.pontive.com/claim/inst_01test#code=abc", expires_at: "2026-12-02T11:00:00Z" };

function project() {
  return tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS });
}

describe("pontive claim", () => {
  it("mints a link, prints it in agent mode, polls every 5 s until claimed, then drops the claim token", async () => {
    const dir = project();
    let reads = 0;
    const { fetch, calls } = fakeFetch((call) => {
      if (call.path.endsWith("/claim-links")) return json(201, LINK);
      return json(200, ++reads < 3 ? { object: "unclaimed_instance", status: "unclaimed" } : { object: "unclaimed_instance", status: "claimed", claimed_at: "2026-12-02T10:00:15Z" });
    });
    const sleeps: number[] = [];
    let opened = false;
    const { code, result, stderr, all } = await runCli(dir, ["claim"], {
      fetch,
      openUrl: async () => (opened = true),
      sleep: async (ms) => void sleeps.push(ms),
    });

    expect(code).toBe(0);
    expect(result).toEqual({ ok: true, command: "claim", instance_id: "inst_01test", status: "claimed" });
    expect(opened).toBe(false);
    expect(stderr.join("\n")).toContain(LINK.url);
    expect(sleeps).toEqual([5000, 5000, 5000]);
    expect(calls.every((c) => c.headers["x-pontive-claim-token"] === SECRETS.claim_token)).toBe(true);
    expect(calls.map((c) => c.path).join(" ")).not.toContain(SECRETS.claim_token);
    expectNoSecrets(all);
    expect(await readKeyless(dir)).toEqual({ ...KEYLESS, claim_token: undefined });
    expect(await readKeyless(dir)).not.toHaveProperty("claim_token");
  });

  it("opens the browser in human mode", async () => {
    const dir = project();
    const { fetch } = fakeFetch((call) => (call.path.endsWith("/claim-links") ? json(201, LINK) : json(200, { status: "claimed" })));
    const urls: string[] = [];
    const { code } = await runCli(dir, ["claim"], { env: {}, fetch, openUrl: async (u) => (urls.push(u), true) });
    expect(code).toBe(0);
    expect(urls).toEqual([LINK.url]);
  });

  it("stops after the timeout and leaves the link with the user", async () => {
    const dir = project();
    const { fetch, calls } = fakeFetch((call) => (call.path.endsWith("/claim-links") ? json(201, LINK) : json(200, { status: "unclaimed" })));
    const { code, result } = await runCli(dir, ["claim"], { fetch });
    expect(code).toBe(0);
    expect(result).toMatchObject({ status: "unclaimed", claim_url: LINK.url, waited_seconds: 300 });
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(60);
    expect((await readKeyless(dir))?.claim_token).toBe(SECRETS.claim_token);
  });

  it("--no-wait returns the link at once", async () => {
    const dir = project();
    const { fetch, calls } = fakeFetch(() => json(201, LINK));
    const { result } = await runCli(dir, ["claim", "--no-wait"], { fetch });
    expect(result).toMatchObject({ status: "unclaimed", claim_url: LINK.url, waited_seconds: 0 });
    expect(calls).toHaveLength(1);
  });

  it("treats 409 instance_claimed as claimed", async () => {
    const dir = project();
    const { fetch } = fakeFetch(() => json(409, errorBody("instance_claimed")));
    const { code, result } = await runCli(dir, ["claim"], { fetch });
    expect(code).toBe(0);
    expect(result.status).toBe("claimed");
    expect((await readKeyless(dir))?.claim_token).toBeUndefined();
  });

  it("exits 5 when Pontive no longer knows the instance", async () => {
    const dir = project();
    const { fetch } = fakeFetch(() => json(404, errorBody("unclaimed_instance_not_found")));
    const { code, result } = await runCli(dir, ["claim"], { fetch });
    expect(code).toBe(5);
    expect(result.error.code).toBe("unclaimed_instance_not_found");
  });

  it("exits 5 for an instance past its expiry, without calling Pontive", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": { ...KEYLESS, expires_at: "2026-11-01T00:00:00Z" } });
    const { fetch, calls } = fakeFetch(() => json(201, LINK));
    const { code } = await runCli(dir, ["claim"], { fetch });
    expect(code).toBe(5);
    expect(calls).toHaveLength(0);
  });

  it("exits 1 with nothing to claim", async () => {
    const { code, result } = await runCli(tempProject({ "package.json": {} }), ["claim"]);
    expect(code).toBe(1);
    expect(result.error.code).toBe("no_unclaimed_instance");
  });
});
