import { describe, expect, it } from "vitest";

import { PontiveAPIError } from "../management";
import { PontivePlatform } from "./index";

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body?: string;
}

function fakeFetch(handle: (req: Seen) => Response) {
  const calls: Seen[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const seen: Seen = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(seen);
    return handle(seen);
  }) as typeof fetch;
  return { fn, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("PontivePlatform", () => {
  it("sends a workspace key to api.pontive.com", async () => {
    const f = fakeFetch(() => json(200, { id: "proj_1" }));
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {} });
    await platform.projects.get("proj_1");
    expect(f.calls[0].url.href).toBe("https://api.pontive.com/v1/projects/proj_1");
    expect(f.calls[0].headers.get("authorization")).toBe("Bearer pontive_wsk_abc");
  });

  it("reads the environment, a personal access token and another installation's host", async () => {
    const f = fakeFetch(() => json(200, { object: "list", data: [], pagination: { page: 1, limit: 25, total: 0, total_pages: 0 } }));
    const platform = new PontivePlatform({
      fetch: f.fn,
      env: { PONTIVE_ACCESS_TOKEN: "pontive_pat_xyz", PONTIVE_PLATFORM_URL: "https://api.pontive-dev.com/v1" },
    });
    await platform.instances.list({ project_id: "proj_1" });
    expect(f.calls[0].url.origin + f.calls[0].url.pathname).toBe("https://api.pontive-dev.com/v1/instances");
    expect(f.calls[0].url.searchParams.get("project_id")).toBe("proj_1");
    expect(f.calls[0].headers.get("authorization")).toBe("Bearer pontive_pat_xyz");
  });

  it("creates an instance's secret key, and types a refusal", async () => {
    const f = fakeFetch((req) =>
      req.method === "POST"
        ? json(201, { object: "secret_key", id: "apikey_1", value: "pontive_sk_sandbox_us_x" })
        : json(403, { error: { type: "forbidden", code: "credential_refused", message: "done in the dashboard" } }),
    );
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {} });
    const key = await platform.instances.createSecretKey("ins_1", { name: "ci", role: "developer" });
    expect(key.value).toBe("pontive_sk_sandbox_us_x");
    expect(f.calls[0].url.pathname).toBe("/v1/instances/ins_1/secret-keys");

    const err = await platform.workspaces.get("ws_1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PontiveAPIError);
    expect((err as PontiveAPIError).status).toBe(403);
  });

  it("needs a credential", () => {
    expect(() => new PontivePlatform({ env: {} })).toThrow(/no credential/);
  });

  it("has no session-only routes", () => {
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", env: {} });
    expect("create" in platform.workspaces).toBe(false);
    expect("delete" in platform.workspaces).toBe(false);
    expect("personalAccessTokens" in platform).toBe(false);
  });
});
