import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RUNTIME_CONFIG_PATHS,
  fetchRuntimeConfig,
  isExactVersion,
} from "./runtime-config";

type Answer = { ok: boolean; body?: unknown; throws?: boolean; hang?: boolean };

function fetchAnswering(answers: Record<string, Answer>) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const answer = answers[url];
    if (!answer) return { ok: false, json: async () => ({}) } as Response;
    if (answer.throws) throw new TypeError("network");
    if (answer.hang) {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }

    return { ok: answer.ok, json: async () => answer.body } as Response;
  }) as unknown as typeof fetch;

  return { fetchImpl, calls };
}

// The suite runs in vitest's node environment (see vitest.config.ts), so a
// host page naming a URL is stood in by a bare `window` object.
const globals = globalThis as { window?: Partial<Window> };

afterEach(() => {
  vi.useRealTimers();
  delete globals.window;
});

describe("isExactVersion", () => {
  it("accepts one release and nothing else", () => {
    expect(isExactVersion("2.16.4")).toBe(true);
    expect(isExactVersion("^2.16.0")).toBe(false);
    expect(isExactVersion("latest")).toBe(false);
    expect(isExactVersion(2)).toBe(false);
  });
});

describe("fetchRuntimeConfig", () => {
  it("returns the platform's answer from the proxied path first", async () => {
    const { fetchImpl, calls } = fetchAnswering({
      [RUNTIME_CONFIG_PATHS[0]]: {
        ok: true,
        body: {
          core_elements_version: "2.16.4",
          source: "deployment",
          assets: { js: "https://cdn.example/index.mjs", css: "https://cdn.example/styles.css" },
        },
      },
    });

    const config = await fetchRuntimeConfig({ fetchImpl });

    expect(config).toEqual({
      core_elements_version: "2.16.4",
      source: "deployment",
      catalog_revision: undefined,
      assets: { js: "https://cdn.example/index.mjs", css: "https://cdn.example/styles.css" },
    });
    expect(calls).toEqual([RUNTIME_CONFIG_PATHS[0]]);
  });

  it("falls through to the direct path when the proxied one is not there", async () => {
    const { fetchImpl, calls } = fetchAnswering({
      [RUNTIME_CONFIG_PATHS[0]]: { ok: false },
      [RUNTIME_CONFIG_PATHS[1]]: { ok: true, body: { core_elements_version: "2.16.4" } },
    });

    const config = await fetchRuntimeConfig({ fetchImpl });

    expect(config?.core_elements_version).toBe("2.16.4");
    expect(calls).toEqual([...RUNTIME_CONFIG_PATHS]);
  });

  it("returns null when nothing trustworthy answers", async () => {
    const { fetchImpl } = fetchAnswering({
      [RUNTIME_CONFIG_PATHS[0]]: { ok: true, body: { core_elements_version: "^2" } },
      [RUNTIME_CONFIG_PATHS[1]]: { throws: true, ok: false },
    });

    expect(await fetchRuntimeConfig({ fetchImpl })).toBeNull();
  });

  it("drops assets that are not a pair of absolute URLs", async () => {
    const { fetchImpl } = fetchAnswering({
      [RUNTIME_CONFIG_PATHS[0]]: {
        ok: true,
        body: { core_elements_version: "2.16.4", assets: { js: "/index.mjs", css: "" } },
      },
    });

    const config = await fetchRuntimeConfig({ fetchImpl });

    expect(config?.assets).toBeUndefined();
  });

  it("gives up on a hanging endpoint after the timeout", async () => {
    vi.useFakeTimers();
    const { fetchImpl } = fetchAnswering({
      [RUNTIME_CONFIG_PATHS[0]]: { ok: false, hang: true },
      [RUNTIME_CONFIG_PATHS[1]]: { ok: false, hang: true },
    });

    const pending = fetchRuntimeConfig({ fetchImpl, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(50);

    expect(await pending).toBeNull();
  });

  it("uses a URL the host page names outright", async () => {
    globals.window = {
      __saasbaseRuntimeConfigUrl: "https://auth.example.com/auth/v1/runtime-config",
    };
    const { fetchImpl, calls } = fetchAnswering({
      "https://auth.example.com/auth/v1/runtime-config": {
        ok: true,
        body: { core_elements_version: "2.16.4" },
      },
    });

    await fetchRuntimeConfig({ fetchImpl });

    expect(calls).toEqual(["https://auth.example.com/auth/v1/runtime-config"]);
  });
});
