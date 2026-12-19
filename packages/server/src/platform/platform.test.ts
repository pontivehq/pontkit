import { describe, expect, it } from "vitest";

import { ConflictError, PontiveAPIError } from "../management";
import { OrganizationLimitExceededError, PontivePlatform, PreviewStaleError, TenancyModeB2BError } from "./index";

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

  it("mints a decision key, a resource server's for fromToken and decisions (pontive-spec 53 §12; 56 §6.1)", async () => {
    const f = fakeFetch(() => json(201, { object: "secret_key", id: "apikey_2", role: "decision", value: "pontive_sk_sandbox_us_y" }));
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {} });
    const key = await platform.instances.createSecretKey("ins_1", { name: "api-server", role: "decision" });
    expect(key.role).toBe("decision");
    expect(JSON.parse(f.calls[0].body!)).toEqual({ name: "api-server", role: "decision" });
  });

  it("previews a project's upgrade to b2b and upgrades with the preview's token", async () => {
    const preview = {
      object: "project_upgrade_preview",
      project_id: "proj_1",
      plan: "pro",
      irreversible: true,
      charges: {
        currency: "USD",
        b2b_project: "90.00",
        b2b_project_prorated: "45.00",
        b2b_project_prorated_until: "2027-01-01T00:00:00Z",
        b2b_project_recurring: "90.00",
      },
      token: "1765790400.abc",
      expires_at: "2026-12-15T09:45:00Z",
    };
    const f = fakeFetch((req) =>
      req.url.pathname.endsWith("/upgrade/preview") ? json(200, preview) : json(200, { object: "project", id: "proj_1", tenancy_mode: "b2b" }),
    );
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {} });

    const got = await platform.projects.previewUpgrade("proj_1");
    expect(got.charges?.b2b_project_prorated).toBe("45.00");
    expect(got.charges?.b2b_project_recurring).toBe("90.00");
    const project = await platform.projects.upgrade("proj_1", { token: got.token });
    expect(project.tenancy_mode).toBe("b2b");
    expect(f.calls[0].method).toBe("POST");
    expect(f.calls[0].url.pathname).toBe("/v1/projects/proj_1/upgrade/preview");
    expect(f.calls[1].method).toBe("POST");
    expect(f.calls[1].url.pathname).toBe("/v1/projects/proj_1/upgrade");
    expect(JSON.parse(f.calls[1].body ?? "{}")).toEqual({ token: "1765790400.abc" });
  });

  it.each([
    ["preview_stale", PreviewStaleError],
    ["organization_limit_exceeded", OrganizationLimitExceededError],
    ["tenancy_mode_b2b", TenancyModeB2BError],
  ] as const)("types the upgrade's 409 %s", async (code, Kind) => {
    const f = fakeFetch(() => json(409, { error: { type: "conflict_error", code, message: "no" } }));
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {}, maxRetries: 0 });
    const err = await platform.projects.upgrade("proj_1", { token: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Kind);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as PontiveAPIError).code).toBe(code);
    expect((err as Error).name).toBe(Kind.name);
  });

  it("keeps any other 409 a plain ConflictError", async () => {
    const f = fakeFetch(() => json(409, { error: { code: "seat_limit_reached", message: "full" } }));
    const platform = new PontivePlatform({ workspaceKey: "pontive_wsk_abc", fetch: f.fn, env: {}, maxRetries: 0 });
    const err = await platform.projects.upgrade("proj_1", { token: "t" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).not.toBeInstanceOf(PreviewStaleError);
    expect(err).not.toBeInstanceOf(OrganizationLimitExceededError);
    expect(err).not.toBeInstanceOf(TenancyModeB2BError);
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
