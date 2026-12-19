import { describe, expect, it } from "vitest";
import { SECRETS, errorBody, expectNoSecrets, fakeFetch, json, runCli, tempProject } from "../testing";

const KEYLESS = {
  instance_id: "ins_01test",
  issuer: "https://x.auth.eu.pontive.dev",
  app_id: "app_01test",
  claim_token: SECRETS.claim_token,
  expires_at: "2026-12-09T10:00:00Z",
  region: "eu",
};
const ENV = `PONTIVE_ISSUER=https://x.auth.eu.pontive.dev\nPONTIVE_CLIENT_ID=app_01test\nPONTIVE_SECRET_KEY=${SECRETS.secret_key}\n`;

describe("pontive status", () => {
  it("shows the instance and which variables are set, names only", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS, ".env.local": ENV });
    const { fetch } = fakeFetch(() => json(200, { object: "unclaimed_instance", status: "unclaimed", region: "eu", expires_at: KEYLESS.expires_at }));
    const { code, result, all } = await runCli(dir, ["status"], { fetch });
    expect(code).toBe(0);
    expect(result).toEqual({
      ok: true,
      command: "status",
      instance: {
        instance_id: "ins_01test",
        region: "eu",
        issuer: KEYLESS.issuer,
        app_id: "app_01test",
        status: "unclaimed",
        expires_at: KEYLESS.expires_at,
        checked_with_pontive: true,
      },
      variables: {
        set: ["PONTIVE_ISSUER", "PONTIVE_CLIENT_ID", "PONTIVE_SECRET_KEY"],
        missing: ["PONTIVE_CLIENT_SECRET", "PONTIVE_SESSION_SECRET", "PONTIVE_INSTANCE_ID"],
      },
    });
    expectNoSecrets(all);
  });

  it("records a claim it finds", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS });
    const { fetch } = fakeFetch(() => json(200, { status: "claimed", claimed_at: "2026-12-02T09:00:00Z" }));
    const { result } = await runCli(dir, ["status"], { fetch });
    expect(result.instance).toMatchObject({ status: "claimed", claimed_at: "2026-12-02T09:00:00Z" });
    expect(result.instance).not.toHaveProperty("expires_at");
    const again = await runCli(dir, ["status"], { fetch: fakeFetch(() => json(500, {})).fetch });
    expect(again.result.instance).toMatchObject({ status: "claimed", checked_with_pontive: false });
  });

  it("exits 5 for an expired instance", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS });
    const { fetch } = fakeFetch(() => json(404, errorBody("unclaimed_instance_not_found")));
    const { code, result } = await runCli(dir, ["status"], { fetch });
    expect(code).toBe(5);
    expect(result).toMatchObject({ ok: false, instance: { status: "expired" } });
  });

  it("falls back to what is on disk when Pontive cannot be reached", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS });
    const { fetch } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const { code, result } = await runCli(dir, ["status"], { fetch });
    expect(code).toBe(0);
    expect(result.instance).toMatchObject({ status: "unclaimed", checked_with_pontive: false });
  });

  it("--offline does not call Pontive", async () => {
    const dir = tempProject({ "package.json": {}, ".pontive/keyless.json": KEYLESS });
    const { fetch, calls } = fakeFetch(() => json(500, {}));
    await runCli(dir, ["status", "--offline"], { fetch });
    expect(calls).toHaveLength(0);
  });

  it("reports a configured instance and no instance", async () => {
    const configured = await runCli(tempProject({ ".env.local": ENV }), ["status"]);
    expect(configured.result.instance).toMatchObject({ status: "configured", issuer: "https://x.auth.eu.pontive.dev" });
    const none = await runCli(tempProject(), ["status"]);
    expect(none.result.instance).toBeNull();
    expect(none.code).toBe(0);
  });

  it("reads a Nuxt app's .env, the file Nuxt loads", async () => {
    const nuxt = await runCli(tempProject({ "package.json": { dependencies: { nuxt: "4" } }, ".env": ENV }), ["status"]);
    expect(nuxt.result.instance).toMatchObject({ status: "configured", issuer: "https://x.auth.eu.pontive.dev" });
    const other = await runCli(tempProject({ "package.json": { dependencies: { express: "5" } }, ".env": ENV }), ["status"]);
    expect(other.result.instance).toBeNull();
  });

  it("prints names, not values, in human mode", async () => {
    const dir = tempProject({ ".env.local": ENV });
    const { stdout, all } = await runCli(dir, ["status"], { env: {} });
    expect(stdout[0]).toContain("Set:       PONTIVE_ISSUER, PONTIVE_CLIENT_ID, PONTIVE_SECRET_KEY");
    expectNoSecrets(all);
  });
});
