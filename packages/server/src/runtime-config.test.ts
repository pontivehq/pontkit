import { describe, expect, it } from "vitest";
import { AFTER_FAILURE_MS, cacheLifetime, createRuntimeConfigCache, MAX_BODY_BYTES } from "./runtime-config";

const URL_ = "https://i.example/v1/frontend/runtime-config";
const AUTH_API = "public, max-age=60, stale-while-revalidate=300";

/** An issuer whose answers the test hands out, one per read, each when the test says. */
function issuer() {
  const reads: { answer: (res: Response) => void; fail: (err: Error) => void }[] = [];
  const fetchImpl = ((input: RequestInfo | URL) => {
    expect(String(input)).toBe(URL_);
    return new Promise<Response>((answer, fail) => reads.push({ answer, fail }));
  }) as typeof fetch;
  const json = (body: unknown, cacheControl = AUTH_API, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "cache-control": cacheControl } });
  return { reads, fetchImpl, json };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("cacheLifetime", () => {
  it("reads auth-api's header", () => {
    expect(cacheLifetime(AUTH_API)).toEqual({ fresh: 60, stale: 300 });
  });

  it("keeps nothing it is told not to keep, or not told to keep", () => {
    for (const header of ["no-store", "no-cache, max-age=60", "private, max-age=60", "", null, "max-age=abc"]) {
      expect(cacheLifetime(header)).toEqual({ fresh: 0, stale: 0 });
    }
  });

  it("takes the server's word only so far", () => {
    expect(cacheLifetime("max-age=86400, stale-while-revalidate=86400")).toEqual({ fresh: 300, stale: 3600 });
  });
});

describe("the runtime config cache", () => {
  it("waits briefly for the first read, then serves the copy while it is fresh", async () => {
    const { reads, fetchImpl, json } = issuer();
    const t = clock();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl, now: t.now });

    const first = cache.forPage(1000);
    reads[0]!.answer(json({ pontkit_version: "1.0.0" }));
    expect(await first).toEqual({ pontkit_version: "1.0.0" });

    t.advance(59_000);
    expect(await cache.forPage(1000)).toEqual({ pontkit_version: "1.0.0" });
    expect(reads).toHaveLength(1);
  });

  it("serves a stale copy at once while one read refreshes it, and waits again only past that", async () => {
    const { reads, fetchImpl, json } = issuer();
    const t = clock();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl, now: t.now });
    const first = cache.forPage(1000);
    reads[0]!.answer(json({ pontkit_version: "1.0.0" }));
    await first;

    t.advance(61_000);
    expect(await cache.forPage(1000)).toEqual({ pontkit_version: "1.0.0" });
    expect(await cache.forPage(1000)).toEqual({ pontkit_version: "1.0.0" });
    // One refresh for both pages.
    expect(reads).toHaveLength(2);
    reads[1]!.answer(json({ pontkit_version: "1.0.1" }));
    await tick();
    expect(await cache.forPage(1000)).toEqual({ pontkit_version: "1.0.1" });

    // Past fresh and stale: the page waits for a new read, as for the first.
    t.advance(361_000);
    const later = cache.forPage(1000);
    expect(reads).toHaveLength(3);
    reads[2]!.answer(json({ pontkit_version: "1.0.2" }));
    expect(await later).toEqual({ pontkit_version: "1.0.2" });
  });

  it("reads once for pages that ask at the same time", async () => {
    const { reads, fetchImpl, json } = issuer();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl });
    const pages = [cache.forPage(1000), cache.forPage(1000), cache.forPage(1000)];
    expect(reads).toHaveLength(1);
    reads[0]!.answer(json({ pontkit_version: "1.0.0" }));
    expect(await Promise.all(pages)).toEqual([{ pontkit_version: "1.0.0" }, { pontkit_version: "1.0.0" }, { pontkit_version: "1.0.0" }]);
  });

  it("renders without it past the wait, and the read carries on for the next page", async () => {
    const { reads, fetchImpl, json } = issuer();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl });
    expect(await cache.forPage(10)).toBeUndefined();

    reads[0]!.answer(json({ pontkit_version: "1.0.0" }));
    await tick();
    expect(await cache.forPage(10)).toEqual({ pontkit_version: "1.0.0" });
    expect(reads).toHaveLength(1);
  });

  it("gives the page that waited an answer it may not keep, and keeps none", async () => {
    const { reads, fetchImpl, json } = issuer();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl });
    const first = cache.forPage(1000);
    reads[0]!.answer(json({ pontkit_version: "1.0.0" }, "no-store"));
    expect(await first).toEqual({ pontkit_version: "1.0.0" });

    void cache.forPage(1000);
    expect(reads).toHaveLength(2);
  });

  it("gives nothing for a refusal, a body that is not an object, or one too big to put in a page", async () => {
    for (const res of [
      new Response(JSON.stringify({ error: { code: "instance_unavailable" } }), { status: 403 }),
      new Response("[1, 2]"),
      new Response("not json"),
      new Response(JSON.stringify({ pontkit_version: "1.0.0", pad: "x".repeat(MAX_BODY_BYTES) })),
    ]) {
      const { reads, fetchImpl } = issuer();
      const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl });
      const page = cache.forPage(1000);
      reads[0]!.answer(res);
      expect(await page).toBeUndefined();
    }
  });

  it("does not make pages wait on an issuer that just failed, but asks again", async () => {
    const { reads, fetchImpl, json } = issuer();
    const t = clock();
    const cache = createRuntimeConfigCache({ url: URL_, fetch: fetchImpl, now: t.now });
    const first = cache.forPage(1000);
    reads[0]!.fail(new TypeError("fetch failed"));
    expect(await first).toBeUndefined();

    // At once, with no wait, while a new read goes out.
    const started = Date.now();
    expect(await cache.forPage(1000)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    expect(reads).toHaveLength(2);

    reads[1]!.answer(json({ pontkit_version: "1.0.0" }));
    await tick();
    expect(await cache.forPage(1000)).toEqual({ pontkit_version: "1.0.0" });

    // Once the failure is old, a page with no copy waits again.
    t.advance(AFTER_FAILURE_MS + 400_000);
    const later = cache.forPage(1000);
    reads[2]!.answer(json({ pontkit_version: "1.0.1" }));
    expect(await later).toEqual({ pontkit_version: "1.0.1" });
  });
});
