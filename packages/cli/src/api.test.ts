import { describe, expect, it } from "vitest";
import { PontiveApi, apiBaseUrl, type CreateUnclaimedInstanceRequest } from "./api";
import { ExitCode } from "./exit-codes";
import { errorBody, fakeFetch, json } from "./testing";

const body: CreateUnclaimedInstanceRequest = { encryption_key: { kty: "EC", crv: "P-256", x: "x", y: "y" }, client: { name: "pontive-cli", version: "1" } };

function api(handler: Parameters<typeof fakeFetch>[0]) {
  const { fetch, calls } = fakeFetch(handler);
  const sleeps: number[] = [];
  const client = new PontiveApi({ baseUrl: "https://api.example.test", fetch, sleep: async (ms) => void sleeps.push(ms) });
  return { client, calls, sleeps };
}

describe("the API client", () => {
  it("defaults to api.pontive.com and honours PONTIVE_API_URL", () => {
    expect(apiBaseUrl({})).toBe("https://api.pontive.com");
    expect(apiBaseUrl({ PONTIVE_API_URL: "http://localhost:8080/" })).toBe("http://localhost:8080");
  });

  it("retries a 5xx with the same idempotency key, backing off", async () => {
    let n = 0;
    const { client, calls, sleeps } = api(() => (++n < 4 ? json(503, {}) : json(201, { instance_id: "inst_1" })));
    await expect(client.provision(body, "idem-1")).resolves.toMatchObject({ instance_id: "inst_1" });
    expect(new Set(calls.map((c) => c.headers["x-idempotency-key"]))).toEqual(new Set(["idem-1"]));
    expect(calls[0].path).toBe("/v1/unclaimed-instances");
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it("retries a network failure", async () => {
    let n = 0;
    const { client } = api(() => {
      if (++n <= 2) throw new TypeError("fetch failed");
      return json(201, { instance_id: "inst_1" });
    });
    await expect(client.provision(body, "k")).resolves.toMatchObject({ instance_id: "inst_1" });
  });

  it("gives up after its retries with the 503's code and Retry-After", async () => {
    const { client, sleeps } = api(() => json(503, errorBody("unclaimed_instances_unavailable"), { "retry-after": "120" }));
    await expect(client.provision(body, "k")).rejects.toMatchObject({
      code: "unclaimed_instances_unavailable",
      exitCode: ExitCode.Error,
      extra: { retry_after: 120 },
    });
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it("waits a short Retry-After rather than its own backoff", async () => {
    let n = 0;
    const { client, sleeps } = api(() => (++n === 1 ? json(503, {}, { "retry-after": "7" }) : json(201, {})));
    await client.provision(body, "k");
    expect(sleeps).toEqual([7000]);
  });

  it("maps 429 to exit 3 with retry_after, without retrying", async () => {
    const { client, calls } = api(() => json(429, errorBody("unclaimed_instance_limit"), { "retry-after": "3600" }));
    await expect(client.provision(body, "k")).rejects.toMatchObject({
      code: "unclaimed_instance_limit",
      exitCode: ExitCode.RateLimited,
      extra: { retry_after: 3600 },
    });
    expect(calls).toHaveLength(1);
  });

  it("maps 401 and an unknown instance to exit 5", async () => {
    await expect(api(() => json(401, errorBody("invalid_api_key"))).client.getUnclaimed("inst_1", "t")).rejects.toMatchObject({
      exitCode: ExitCode.ExpiredOrClaimedAway,
    });
    await expect(api(() => json(404, errorBody("unclaimed_instance_not_found"))).client.getUnclaimed("inst_1", "t")).rejects.toMatchObject({
      code: "unclaimed_instance_not_found",
      exitCode: ExitCode.ExpiredOrClaimedAway,
    });
  });

  it("passes other refusals through with their code", async () => {
    await expect(api(() => json(409, errorBody("instance_claimed"))).client.mintClaimLink("inst_1", "t")).rejects.toMatchObject({
      code: "instance_claimed",
      exitCode: ExitCode.Error,
    });
  });

  it("sends the claim token in its header, never the URL", async () => {
    const { client, calls } = api(() => json(201, { url: "u", expires_at: "e" }));
    await client.mintClaimLink("inst_1", "pontive_ct_secret");
    expect(calls[0].path).toBe("/v1/unclaimed-instances/inst_1/claim-links");
    expect(calls[0].headers["x-pontive-claim-token"]).toBe("pontive_ct_secret");
  });
});
