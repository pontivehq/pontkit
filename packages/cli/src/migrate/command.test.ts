import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Runtime } from "../command";
import { main } from "../main";
import type { Output } from "../output";
import { STATE_FILE } from "./state";

const KEY = "pontive_sk_sandbox_us_FAKEFAKEFAKEFAKEFAKE0";

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

/** A fake management API: answers the migration routes and records every call. */
function fakeApi(
  overrides: {
    revertRemaining?: number[];
    userOutcome?: (index: number) => string;
    /** The server's root member for a row sent with root_roles: default created. */
    rootMember?: (index: number, dryRun: boolean) => { outcome: string; warning?: { field: string; code: string } } | undefined;
    /** An API from before root roles in the import: drops root_roles, or refuses them. */
    oldServer?: "ignores" | "refuses";
    /** Answers POST /v1/users/import with this error. */
    importError?: { status: number; code: string };
  } = {},
) {
  const calls: Call[] = [];
  let batch = 0;
  const remaining = [...(overrides.revertRemaining ?? [0])];
  const run = (body?: Record<string, unknown>) => ({
    object: "user_import",
    id: "uimp_T",
    name: body?.name ?? "r",
    status: "open",
    migration_source_id: body?.migration_source_id ?? "msrc_S",
    options: body?.options ?? { on_existing: "skip", identity_connections: [], totp_app_ids: [] },
    counts: { batches: batch, users_created: 3 },
    created_at: "2026-12-02T00:00:00Z",
  });
  let created: ReturnType<typeof run> | undefined;

  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const method = init?.method ?? "GET";
    if (url.host !== "api.test") throw new Error(`unexpected host ${url.host}`);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    calls.push({ method, path: url.pathname + url.search, body });
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

    if (method === "POST" && url.pathname === "/v1/user-imports") {
      created = run(body);
      return new Response(JSON.stringify(created), { status: 201 });
    }
    if (method === "GET" && url.pathname === "/v1/user-imports/uimp_T") return ok(created ?? run());
    if (method === "POST" && url.pathname === "/v1/users/import") {
      const users = body!.users as { legacy_subject?: string; root_roles?: string[] }[];
      if (overrides.importError) {
        return new Response(JSON.stringify({ error: { code: overrides.importError.code, message: "refused" } }), { status: overrides.importError.status });
      }
      if (overrides.oldServer === "refuses" && users.some((u) => u.root_roles)) {
        const index = users.findIndex((u) => u.root_roles);
        return new Response(JSON.stringify({ error: { code: "invalid_request", message: `unknown field "root_roles"`, param: `users[${index}].root_roles` } }), { status: 400 });
      }
      if (!body!.dry_run) batch++;
      return ok({
        object: "user_import_batch",
        user_import_id: "uimp_T",
        ...(body!.dry_run ? {} : { batch }),
        dry_run: body!.dry_run,
        counts: { created: users.length, updated: 0, skipped: 0, failed: 0 },
        records: users.map((u, index) => {
          const outcome = overrides.userOutcome?.(index) ?? "created";
          // The API answers user_id for an applied row and a matched one, never for a dry run's creation.
          const userId = outcome !== "failed" && (!body!.dry_run || outcome !== "created") ? `user_${u.legacy_subject}` : undefined;
          const record: Record<string, unknown> = { index, key: u.legacy_subject, outcome, user_id: userId };
          if (u.root_roles?.length && outcome !== "failed" && !overrides.oldServer) {
            const root = overrides.rootMember?.(index, body!.dry_run as boolean) ?? { outcome: "created" };
            record.root_member = { outcome: root.outcome, roles: [...new Set(u.root_roles)].sort() };
            if (root.warning) record.warnings = [root.warning];
          }
          return record;
        }),
      });
    }
    if (method === "POST" && url.pathname === "/v1/organizations/import") {
      const orgs = body!.organizations as { external_id: string }[];
      return ok({
        object: "organization_import_batch",
        user_import_id: "uimp_T",
        dry_run: body!.dry_run,
        counts: { created: orgs.length, updated: 0, skipped: 0, failed: 0 },
        records: orgs.map((o, index) => ({ index, key: o.external_id, outcome: "created" })),
      });
    }
    if (method === "POST" && url.pathname === "/v1/user-imports/uimp_T/revert") {
      if (body!.dry_run) return ok({ object: "user_import_revert", dry_run: true, users_deleted: 3, organizations_deleted: 1, kept: [{ user_id: "user_k", reason: "signed_in" }], remaining: 0 });
      return ok({ object: "user_import_revert", dry_run: false, users_deleted: 2, organizations_deleted: 1, kept: [], remaining: remaining.shift() ?? 0 });
    }
    if (method === "GET" && url.pathname === "/v1/user-imports/uimp_T/records") {
      const page = Number(url.searchParams.get("page"));
      return ok({
        object: "list",
        data: [{ kind: "user", batch: 1, index: page, key: `k${page}`, outcome: "failed", errors: [{ code: "identifier_conflict", message: "Another user has this email" }] }],
        pagination: { page, limit: 100, total: 2, total_pages: 2 },
      });
    }
    if (method === "POST" && url.pathname === "/v1/authn/migration-sources") {
      return new Response(JSON.stringify({ object: "migration_source", id: "msrc_N", name: body!.name, source_type: body!.source_type, hash_config: { firebase_scrypt: null }, created_at: "x" }), { status: 201 });
    }
    return new Response(JSON.stringify({ error: { code: "not_found", message: `No route ${method} ${url.pathname}` } }), { status: 404 });
  }) as typeof globalThis.fetch;

  return { fetch, calls };
}

function workspace(users = 3, organizations: object[] = []): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "pontive-migrate-cmd-"));
  const lines = [JSON.stringify({ format: "pontive-users/v1", source_type: "auth0", exported_at: "2026-12-02T00:00:00Z" })];
  for (let i = 0; i < users; i++) lines.push(JSON.stringify({ kind: "user", legacy_subject: `auth0|${i}`, email: `u${i}@example.com`, password_hash: { hasher: "bcrypt", value: "$2b$10$FAKE" } }));
  for (const o of organizations) lines.push(JSON.stringify({ kind: "organization", ...o }));
  lines.push(JSON.stringify({ kind: "summary", users, organizations: organizations.length, password_users_without_hash: 2 }));
  const file = join(dir, "users.ndjson");
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return { dir, file };
}

async function cli(argv: string[], options: { fetch: typeof fetch; env?: Record<string, string>; interactive?: boolean; answer?: boolean; cwd?: string }) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const asked: string[] = [];
  const out: Output = { info: (m) => void stderr.push(m), warn: (m) => void stderr.push(m), result: (t) => void stdout.push(t) };
  const runtime = (): Runtime => ({
    fetch: options.fetch,
    exec: async () => 0,
    openUrl: async () => false,
    ask: async (q) => {
      asked.push(q);
      return options.answer ?? false;
    },
    interactive: options.interactive ?? false,
    sleep: async () => {},
    now: () => new Date("2026-12-02T10:00:00Z"),
  });
  const code = await main({
    argv,
    env: { PONTIVE_SECRET_KEY: KEY, PONTIVE_MGMT_URL: "https://api.test", ...options.env },
    cwd: options.cwd ?? process.cwd(),
    out,
    runtime,
    signal: new AbortController().signal,
    version: "0.0.0",
  });
  const json = () => JSON.parse(stdout.join("")) as Record<string, any>;
  return { code, stdout, stderr, asked, json };
}

const writes = (calls: Call[]) => calls.filter((c) => c.body && c.body.dry_run === false);

describe("pontive migrate import", () => {
  it("dry-runs by default: a run, every batch with dry_run true, and the report", async () => {
    const { file } = workspace(150, [{ external_id: "o1", name: "O", members: [{ legacy_subject: "auth0|0", roles: ["owner"] }] }]);
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--json"], { fetch: api.fetch });

    expect(r.code).toBe(0);
    const out = r.json();
    expect(out).toMatchObject({ ok: true, command: "migrate", run_id: "uimp_T", applied: false, report: { dry_run: true, users: { created: 150 }, organizations: { created: 1 }, password_users_without_hash: 2 } });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /v1/user-imports", "POST /v1/users/import", "POST /v1/users/import", "POST /v1/organizations/import"]);
    expect(api.calls[0].body).toMatchObject({ migration_source_id: "msrc_S", options: { on_existing: "skip", password_policy_violation: "require_change", emit_events: true, totp_app_ids: [] } });
    expect(writes(api.calls)).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(file, "..", STATE_FILE), "utf8"))).toMatchObject({ run_id: "uimp_T", users_batches_applied: 0 });
    // Never a hash on stdout.
    expect(r.stdout.join("")).not.toContain("$2b$");
  });

  it("refuses --apply in agent mode without --yes, before calling anything", async () => {
    const { file } = workspace();
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply"], { fetch: api.fetch, env: { CLAUDECODE: "1" } });
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({ ok: false, error: { code: "canceled" } });
    expect(r.json().error.message).toMatch(/--yes/);
    expect(api.calls).toHaveLength(0);
  });

  it("refuses --apply without --yes when there is no terminal to ask on", async () => {
    const { file } = workspace();
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply"], { fetch: api.fetch });
    expect(r.code).toBe(2);
    expect(api.calls).toHaveLength(0);
  });

  it("asks after the dry run, and applies nothing when declined", async () => {
    const { file } = workspace();
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply"], { fetch: api.fetch, interactive: true, answer: false });
    expect(r.code).toBe(2);
    expect(r.asked[0]).toMatch(/Apply to run uimp_T: 3 rows written/);
    expect(r.stderr.join("\n")).toContain("Dry run of uimp_T");
    expect(writes(api.calls)).toHaveLength(0);
  });

  it("applies after a full dry run with --yes in agent mode, and records progress", async () => {
    const { file } = workspace(3, [{ external_id: "o1", name: "O", members: [{ legacy_subject: "auth0|0", roles: ["Admin"] }, { legacy_subject: "auth0|1", roles: ["Billing"] }] }]);
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--role-map", "Admin=owner"], { fetch: api.fetch, env: { CODEX_SANDBOX: "1" } });

    expect(r.code).toBe(0);
    const out = r.json();
    expect(out.applied).toBe(true);
    expect(out.report).toMatchObject({ dry_run: false, users: { created: 3 }, organizations: { created: 1 } });
    expect(out.report.failures).toEqual([{ code: "role_not_mapped", kind: "member", count: 1, keys: ["o1/auth0|1 (Billing)"] }]);
    expect(out.dry_run_report.dry_run).toBe(true);

    const sequence = api.calls.map((c) => `${c.method} ${c.path}${c.body && "dry_run" in c.body ? ` dry=${c.body.dry_run}` : ""}`);
    expect(sequence).toEqual([
      "POST /v1/user-imports",
      "POST /v1/users/import dry=true",
      "POST /v1/organizations/import dry=true",
      "POST /v1/users/import dry=false",
      "POST /v1/organizations/import dry=false",
      "GET /v1/user-imports/uimp_T",
    ]);
    const orgBody = writes(api.calls).find((c) => c.path === "/v1/organizations/import")!.body!;
    expect(orgBody.organizations).toEqual([{ external_id: "o1", name: "O", members: [{ legacy_subject: "auth0|0", roles: ["owner"] }] }]);
    expect(JSON.parse(readFileSync(join(file, "..", STATE_FILE), "utf8"))).toMatchObject({ phase: "done", users_batches_applied: 1, organizations_batches_applied: 1 });
  });

  it("resumes an interrupted apply from the state file, in the same run", async () => {
    const { file } = workspace(250);
    const first = fakeApi();
    await cli(["migrate", "import", file, "--source", "msrc_S", "--json"], { fetch: first.fetch });
    const statePath = join(file, "..", STATE_FILE);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    writeFileSync(statePath, JSON.stringify({ ...state, users_batches_applied: 2 }));

    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: api.fetch });
    expect(r.code).toBe(0);
    expect(api.calls.filter((c) => c.method === "POST" && c.path === "/v1/user-imports")).toHaveLength(0);
    const applied = writes(api.calls).filter((c) => c.path === "/v1/users/import");
    expect(applied).toHaveLength(1);
    expect((applied[0].body!.users as unknown[]).length).toBe(50);
    expect(r.stderr.join("\n")).toContain("Continuing run uimp_T");
  });

  it("refuses to continue a started run with different options", async () => {
    const { file } = workspace();
    await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: fakeApi().fetch });
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--on-existing", "update", "--json"], { fetch: fakeApi().fetch });
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("run_options_fixed");
  });

  it("deletes the file and its state after applying with --delete-after", async () => {
    const { file } = workspace();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--delete-after", "--json"], { fetch: fakeApi().fetch });
    expect(r.code).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(file, "..", STATE_FILE))).toBe(false);
  });

  it("needs a source for rows with legacy_subject", async () => {
    const { file } = workspace();
    const api = fakeApi();
    // The run is created without a source.
    const r = await cli(["migrate", "import", file, "--json"], {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const res = await api.fetch(input, init);
        if (String(input).endsWith("/v1/user-imports")) {
          const run = (await res.json()) as Record<string, unknown>;
          return new Response(JSON.stringify({ ...run, migration_source_id: null }), { status: 201 });
        }
        return res;
      }) as typeof fetch,
    });
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("migration_source_required");
    expect(api.calls.filter((c) => c.path === "/v1/users/import")).toHaveLength(0);
  });

  it("prints a report for people", async () => {
    const { file } = workspace();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S"], { fetch: fakeApi().fetch });
    expect(r.code).toBe(0);
    const text = r.stdout.join("\n");
    expect(text).toContain("Dry run of uimp_T: nothing was written.");
    expect(text).toContain("Password users without a hash: 2");
    expect(text).toContain("Re-run with --apply");
  });
});

describe("pontive migrate import, root roles", () => {
  /** A Cognito-style file: users carrying their groups as root_roles. */
  function rootWorkspace(users: { sub: string; root_roles?: string[]; status?: string }[]): string {
    const dir = mkdtempSync(join(tmpdir(), "pontive-migrate-root-"));
    const lines = [JSON.stringify({ format: "pontive-users/v1", source_type: "cognito" })];
    for (const u of users) {
      lines.push(JSON.stringify({ kind: "user", legacy_subject: u.sub, email: `${u.sub}@example.com`, metadata: { cognito_groups: u.root_roles }, root_roles: u.root_roles, status: u.status }));
    }
    const file = join(dir, "users.ndjson");
    writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
    return file;
  }
  const sentUsers = (calls: Call[], dryRun: boolean) =>
    calls.filter((c) => c.path === "/v1/users/import" && c.body!.dry_run === dryRun).flatMap((c) => c.body!.users as Record<string, unknown>[]);
  const rootRoutes = (calls: Call[]) => calls.filter((c) => c.path.includes("/root"));

  it("dry-runs with the mapped root roles in the batch and reports the server's plan", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["Editors"] }, { sub: "b", root_roles: ["Editors", "Readers", "Editors"] }, { sub: "c" }]);
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--role-map", "Editors=editor,Readers=viewer", "--json"], { fetch: api.fetch });

    expect(r.code).toBe(0);
    expect(r.json().report).toMatchObject({ dry_run: true, users: { created: 3 }, root_members: { created: 2, updated: 0, skipped: 0, failed: 0 }, failures: [], warnings: [] });
    expect(sentUsers(api.calls, true).map((u) => u.root_roles)).toEqual([["editor"], ["editor", "viewer"], undefined]);
    expect(sentUsers(api.calls, true)[2]).not.toHaveProperty("root_roles");
    // The server grants them: the CLI calls no root route of its own.
    expect(rootRoutes(api.calls)).toEqual([]);
  });

  it("sends the root roles with the users when applied, and counts the server's root members", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["Editors"] }, { sub: "b", root_roles: ["Editors", "Readers"] }, { sub: "c" }]);
    const api = fakeApi();
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--role-map", "Editors=editor,Readers=viewer", "--apply", "--yes", "--json"], { fetch: api.fetch });

    expect(r.code).toBe(0);
    expect(r.json().report.root_members).toEqual({ created: 2, updated: 0, skipped: 0, failed: 0 });
    expect(sentUsers(api.calls, false).map((u) => u.root_roles)).toEqual([["editor"], ["editor", "viewer"], undefined]);
    expect(rootRoutes(api.calls)).toEqual([]);
  });

  it("sends the groups as exported, deduplicated, without a map", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["editor", "editor"] }]);
    const api = fakeApi();
    await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: api.fetch });
    expect(sentUsers(api.calls, false).map((u) => u.root_roles)).toEqual([["editor"]]);
  });

  it("imports a user holding a group the map does not name without root roles, and reports the server's refusals", async () => {
    const file = rootWorkspace([
      { sub: "a", root_roles: ["Editors", "Marketing"] },
      { sub: "b", root_roles: ["Editors", "Auditors"] },
      { sub: "c", root_roles: ["Owners"] },
      { sub: "d", root_roles: ["Editors"], status: "deactivated" },
      { sub: "e", root_roles: ["Editors"] },
    ]);
    const refusals: Record<number, { field: string; code: string }> = {
      1: { field: "users[1].root_roles[1]", code: "role_not_found" },
      2: { field: "users[2].root_roles[0]", code: "owner_requires_transfer" },
      3: { field: "users[3].root_roles", code: "user_not_active" },
    };
    const api = fakeApi({ rootMember: (i) => (refusals[i] ? { outcome: "failed", warning: refusals[i] } : undefined) });
    const r = await cli(
      ["migrate", "import", file, "--source", "msrc_S", "--role-map", "Editors=editor,Auditors=auditor,Owners=owner", "--apply", "--yes", "--json"],
      { fetch: api.fetch },
    );

    expect(r.code).toBe(0);
    const report = r.json().report;
    expect(report.users.created).toBe(5);
    expect(report.root_members).toEqual({ created: 1, updated: 0, skipped: 0, failed: 4 });
    expect(report.failures).toEqual(
      expect.arrayContaining([
        { code: "role_not_mapped", kind: "root_member", count: 1, keys: ["a (Marketing)"] },
        { code: "role_not_found", kind: "root_member", count: 1, keys: ["b (auditor)"] },
        { code: "owner_requires_transfer", kind: "root_member", count: 1, keys: ["c (owner)"] },
        { code: "user_not_active", kind: "root_member", count: 1, keys: ["d"] },
      ]),
    );
    expect(report.failures).toHaveLength(4);
    // The root members' warnings are failures, not also user warnings.
    expect(report.warnings).toEqual([]);
    expect(report.next_steps.join("\n")).toMatch(/role_not_mapped \(root_member\): .*imported without any root role/);
    expect(report.next_steps.join("\n")).toMatch(/owner_requires_transfer \(root_member\)/);
    // a is imported, sent without root roles; the others with their mapped roles.
    expect(sentUsers(api.calls, false).map((u) => u.root_roles)).toEqual([undefined, ["editor", "auditor"], ["owner"], ["editor"], ["editor"]]);
  });

  it("counts a root member the server skips or updates", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["editor"] }, { sub: "b", root_roles: ["viewer"] }, { sub: "c", root_roles: ["viewer"] }]);
    const outcomes = ["skipped", "updated", "created"];
    const api = fakeApi({ userOutcome: (i) => (i === 2 ? "created" : "skipped"), rootMember: (i) => ({ outcome: outcomes[i] }) });
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--on-existing", "update", "--apply", "--yes", "--json"], { fetch: api.fetch });
    expect(r.json().report.root_members).toEqual({ created: 1, updated: 1, skipped: 1, failed: 0 });
    expect(rootRoutes(api.calls)).toEqual([]);
  });

  it("stops with server_too_old before writing anything when the API drops root_roles", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["editor"] }, { sub: "b" }]);
    const api = fakeApi({ oldServer: "ignores" });
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: api.fetch });

    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("server_too_old");
    expect(r.json().error.message).toMatch(/does not grant root roles in the user import yet.*Nothing was imported/);
    expect(api.calls.filter((c) => c.path === "/v1/users/import").map((c) => c.body!.dry_run)).toEqual([true]);
  });

  it("stops with server_too_old when the API refuses root_roles", async () => {
    const file = rootWorkspace([{ sub: "a", root_roles: ["editor"] }]);
    const api = fakeApi({ oldServer: "refuses" });
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: api.fetch });
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("server_too_old");
  });

  it("passes on an old API when no row names root roles, and stops on a key that may not grant them", async () => {
    const { file } = workspace(2);
    const old = fakeApi({ oldServer: "ignores" });
    const r = await cli(["migrate", "import", file, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: old.fetch });
    expect(r.code).toBe(0);
    expect(r.json().report.root_members).toEqual({ created: 0, updated: 0, skipped: 0, failed: 0 });

    const file2 = rootWorkspace([{ sub: "a", root_roles: ["editor"] }]);
    const denied = fakeApi({ importError: { status: 403, code: "forbidden" } });
    const d = await cli(["migrate", "import", file2, "--source", "msrc_S", "--apply", "--yes", "--json"], { fetch: denied.fetch });
    expect(d.code).toBe(1);
    expect(d.json().error.code).toBe("forbidden");
  });
});

describe("pontive migrate run", () => {
  it("exports and imports in one go, with nothing on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pontive-migrate-run-"));
    const api = fakeApi();
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://api.clerk.com/v1/users")) {
        return new Response(
          JSON.stringify(
            url.includes("starting_after")
              ? []
              : [{ id: "user_1", primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "a@example.com", verification: { status: "verified" } }], created_at: 1700000000000 }],
          ),
        );
      }
      return api.fetch(input, init);
    }) as typeof globalThis.fetch;

    const r = await cli(["migrate", "run", "clerk", "--source", "msrc_S", "--skip-organizations", "--json"], { fetch, env: { CLERK_SECRET_KEY: "sk_test_fake" }, cwd: dir });
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ provider: "clerk", export: { users: 1 }, report: { dry_run: true, users: { created: 1 } } });
    expect(existsSync(join(dir, STATE_FILE))).toBe(false);
  });

  it("asks for a source first", async () => {
    const r = await cli(["migrate", "run", "clerk", "--json"], { fetch: fakeApi().fetch, env: { CLERK_SECRET_KEY: "sk" } });
    expect(r.json().error.code).toBe("migration_source_required");
  });
});

describe("pontive migrate export", () => {
  it("writes the file 0600 with a credential warning, and will not overwrite it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pontive-migrate-export-"));
    const fetch = (async () => new Response(JSON.stringify([]))) as unknown as typeof globalThis.fetch;
    const r = await cli(["migrate", "export", "clerk", "--skip-organizations", "--json"], { fetch, env: { CLERK_SECRET_KEY: "sk" }, cwd: dir });
    expect(r.code).toBe(0);
    const out = r.json();
    expect(out.file).toBe(join(dir, "pontive-users.ndjson"));
    expect(out.warning).toMatch(/password hashes/);
    expect(r.stdout.join("")).not.toContain("sk_");
    const again = await cli(["migrate", "export", "clerk", "--json"], { fetch, env: { CLERK_SECRET_KEY: "sk" }, cwd: dir });
    expect(again.json().error.code).toBe("file_exists");
  });

  it("names the providers when asked for an unknown one", async () => {
    const r = await cli(["migrate", "export", "okta", "--json"], { fetch: fakeApi().fetch });
    expect(r.json().error.message).toMatch(/auth0, clerk, supabase, firebase, cognito/);
  });
});

describe("pontive migrate revert, records, source", () => {
  it("revert dry-runs by default", async () => {
    const api = fakeApi();
    const r = await cli(["migrate", "revert", "uimp_T", "--json"], { fetch: api.fetch });
    expect(r.json()).toMatchObject({ applied: false, dry_run: { users_deleted: 3 } });
    expect(writes(api.calls)).toHaveLength(0);
  });

  it("revert --apply --yes loops until nothing remains", async () => {
    const api = fakeApi({ revertRemaining: [1000, 12, 0] });
    const r = await cli(["migrate", "revert", "uimp_T", "--apply", "--yes", "--json"], { fetch: api.fetch });
    expect(r.json()).toMatchObject({ applied: true, users_deleted: 6, organizations_deleted: 3, calls: 3 });
  });

  it("records pages through every page", async () => {
    const api = fakeApi();
    const r = await cli(["migrate", "records", "uimp_T", "--outcome", "failed", "--json"], { fetch: api.fetch });
    expect(r.json()).toMatchObject({ total: 2, records: [{ key: "k1" }, { key: "k2" }] });
    expect(api.calls.map((c) => c.path)).toEqual(["/v1/user-imports/uimp_T/records?page=1&limit=100&outcome=failed", "/v1/user-imports/uimp_T/records?page=2&limit=100&outcome=failed"]);
  });

  it("source create sends the Firebase parameters, the signer key from the environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pontive-migrate-src-"));
    writeFileSync(join(dir, "hash.txt"), "hash_config {\n  algorithm: SCRYPT,\n  base64_salt_separator: Bw==,\n  rounds: 8,\n  mem_cost: 14,\n}\n");
    const api = fakeApi();
    const r = await cli(["migrate", "source", "create", "--name", "Firebase prod", "--type", "firebase", "--hash-config", "hash.txt", "--json"], {
      fetch: api.fetch,
      env: { FIREBASE_SIGNER_KEY: "c2lnbmVyLWtleS1mYWtl" },
      cwd: dir,
    });
    expect(r.code).toBe(0);
    expect(api.calls[0].body).toEqual({ name: "Firebase prod", source_type: "firebase", hash_config: { firebase_scrypt: { salt_separator: "Bw==", rounds: 8, mem_cost: 14, signer_key: "c2lnbmVyLWtleS1mYWtl" } } });
    expect(r.stdout.join("")).not.toContain("c2lnbmVyLWtleS1mYWtl");
  });

  it("source delete needs --yes in agent mode", async () => {
    const api = fakeApi();
    const r = await cli(["migrate", "source", "delete", "msrc_S", "--json"], { fetch: api.fetch });
    expect(r.code).toBe(2);
    expect(api.calls).toHaveLength(0);
  });
});
