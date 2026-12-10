import { mkdtempSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiBaseUrl, PontiveApi } from "./api";
import { memberCount, organizationBatches, userBatches } from "./batch";
import { FileWriter, fingerprint, formatLine, parseLine, readLines, type Line } from "./format";
import { parseHashConfig, readHashConfig } from "./hash-config";
import { filterIdentities, filterTotp, mapRoles, mapRootRoles, parseIdentityConnections, parseRoleMap, withMappedRootRoles } from "./prepare";
import { ReportBuilder, renderReport } from "./report";
import { loadState, saveState } from "./state";
import type { ImportOrganization, ImportUser } from "./types";

const tmp = () => mkdtempSync(join(tmpdir(), "pontive-migrate-"));

async function* from<T>(items: T[]): AsyncGenerator<T> {
  yield* items;
}

async function all<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("pontive-users/v1", () => {
  it("parses the header, users, organizations and the summary", () => {
    expect(parseLine('{"format":"pontive-users/v1","source_type":"auth0","exported_at":"2026-12-02T00:00:00Z"}', 1)).toEqual({
      kind: "header",
      header: { format: "pontive-users/v1", source_type: "auth0", exported_at: "2026-12-02T00:00:00Z" },
    });
    expect(parseLine('{"kind":"user","email":"a@example.com"}', 2)).toEqual({ kind: "user", user: { email: "a@example.com" } });
    expect(parseLine('{"kind":"organization","external_id":"o1","name":"O"}', 3)).toEqual({ kind: "organization", organization: { external_id: "o1", name: "O", members: [] } });
    expect(parseLine("   ", 4)).toBeUndefined();
  });

  it("refuses bad lines by number, without quoting them", () => {
    expect(() => parseLine('{"kind":"user","password":"hunter2"', 7)).toThrow(/Line 7 is not valid JSON/);
    try {
      parseLine('{"kind":"secret","password":"hunter2"}', 8);
    } catch (error) {
      expect(String(error)).not.toContain("hunter2");
    }
    expect(() => parseLine('{"format":"pontive-users/v1"}', 2)).toThrow(/first line/);
    expect(() => parseLine('{"format":"pontive-users/v2"}', 1)).toThrow(/pontive-users\/v2/);
    expect(() => parseLine('{"kind":"organization","name":"x"}', 3)).toThrow(/external_id/);
  });

  it("writes a 0600 file that reads back line for line, and will not overwrite", async () => {
    const dir = tmp();
    const path = join(dir, "users.ndjson");
    const lines: Line[] = [
      { kind: "header", header: { format: "pontive-users/v1", source_type: "clerk" } },
      { kind: "user", user: { email: "a@example.com", password_hash: { hasher: "bcrypt", value: "$2b$10$x" } } },
      { kind: "organization", organization: { external_id: "o1", name: "O", members: [{ legacy_subject: "u1", roles: ["owner"] }] } },
      { kind: "summary", summary: { users: 1, organizations: 1, password_users_without_hash: 0 } },
    ];
    const writer = new FileWriter(path, false);
    for (const line of lines) await writer.write(line);
    await writer.close();

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await all(readLines(path))).toEqual(lines);
    expect((await readFile(path, "utf8")).split("\n")[1]).toBe(formatLine(lines[1]));
    expect(await fingerprint(path)).toMatch(/^[0-9a-f]{64}$/);

    const again = new FileWriter(path, false);
    await again.write(lines[0]).catch(() => undefined);
    await expect(again.close()).rejects.toThrow(/EEXIST/);
  });
});

describe("batches", () => {
  it("splits users into batches of 100", async () => {
    const users: ImportUser[] = Array.from({ length: 250 }, (_, i) => ({ email: `u${i}@example.com` }));
    expect((await all(userBatches(from(users)))).map((b) => b.length)).toEqual([100, 100, 50]);
  });

  it("splits large users by body size", async () => {
    const big = "x".repeat(200_000);
    const users: ImportUser[] = Array.from({ length: 10 }, (_, i) => ({ email: `u${i}@example.com`, metadata: { big } }));
    const batches = await all(userBatches(from(users)));
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(Buffer.byteLength(JSON.stringify(b))).toBeLessThan(1_000_000);
  });

  it("puts at most 100 organizations in a batch", async () => {
    const orgs: ImportOrganization[] = Array.from({ length: 150 }, (_, i) => ({ external_id: `o${i}`, name: `O${i}`, members: [] }));
    expect((await all(organizationBatches(from(orgs)))).map((b) => b.length)).toEqual([100, 50]);
  });

  it("splits an organization's members across rows, 1,000 per batch, owners in the first row", async () => {
    const members = Array.from({ length: 2500 }, (_, i) => ({ legacy_subject: `u${i}`, roles: i === 2400 ? ["owner"] : ["member"] }));
    const orgs: ImportOrganization[] = [
      { external_id: "small", name: "Small", members: members.slice(0, 600) },
      { external_id: "big", name: "Big", members },
    ];
    const batches = await all(organizationBatches(from(orgs)));

    expect(batches.map(memberCount)).toEqual([1000, 1000, 1000, 100]);
    for (const b of batches) expect(memberCount(b)).toBeLessThanOrEqual(1000);
    const bigRows = batches.flat().filter((o) => o.external_id === "big");
    expect(bigRows.map((o) => o.members.length)).toEqual([400, 1000, 1000, 100]);
    expect(bigRows[0].members[0]).toEqual({ legacy_subject: "u2400", roles: ["owner"] });
    expect(bigRows.reduce((n, o) => n + o.members.length, 0)).toBe(2500);
    expect(new Set(bigRows.flatMap((o) => o.members.map((m) => m.legacy_subject))).size).toBe(2500);
  });

  it("honours both limits together", async () => {
    const orgs: ImportOrganization[] = Array.from({ length: 5 }, (_, i) => ({ external_id: `o${i}`, name: "O", members: Array.from({ length: 3 }, (_, j) => ({ user_id: `user_${i}_${j}`, roles: ["member"] })) }));
    const batches = await all(organizationBatches(from(orgs), { organizations: 2, members: 5 }));
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(2);
      expect(memberCount(b)).toBeLessThanOrEqual(5);
    }
    expect(batches.reduce((n, b) => n + memberCount(b), 0)).toBe(15);
  });
});

describe("role mapping and connections", () => {
  it("parses --role-map pairs, comma-separated and repeated", () => {
    expect(parseRoleMap([])).toBeUndefined();
    expect(Object.fromEntries(parseRoleMap(["org:admin=owner,org:member=member", "Editor=admin"])!)).toEqual({ "org:admin": "owner", "org:member": "member", Editor: "admin" });
    expect(() => parseRoleMap(["admin"])).toThrow(/source_role=pontive_role/);
  });

  it("maps roles, and fails a member with an unmapped role locally", () => {
    const { organization, failures } = mapRoles(
      { external_id: "o1", name: "O", members: [{ legacy_subject: "a", roles: ["org:admin"] }, { legacy_subject: "b", roles: ["org:billing"] }, { user_external_id: "c", roles: ["org:admin", "org:member"] }] },
      parseRoleMap(["org:admin=owner,org:member=owner"]),
    );
    expect(organization.members).toEqual([{ legacy_subject: "a", roles: ["owner"] }, { user_external_id: "c", roles: ["owner"] }]);
    expect(failures).toEqual([{ organization: "o1", member: "b", code: "role_not_mapped", role: "org:billing" }]);
  });

  it("passes roles through without a map", () => {
    const org = { external_id: "o1", name: "O", members: [{ legacy_subject: "a", roles: ["anything"] }] };
    expect(mapRoles(org, undefined)).toEqual({ organization: org, failures: [] });
  });

  it("maps root roles all or nothing, as a member's, and sends a user holding an unmapped one without any", () => {
    const map = parseRoleMap(["Editors=editor,Admins=admin,Staff=editor"]);
    expect(mapRootRoles(["Editors", "Staff", "Admins"], map)).toEqual({ roles: ["editor", "admin"] });
    expect(mapRootRoles(["Editors", "Marketing"], map)).toEqual({ unmapped: "Marketing" });
    expect(mapRootRoles(["x", "x"], undefined)).toEqual({ roles: ["x"] });

    expect(withMappedRootRoles({ email: "a@example.com", root_roles: ["Editors", "Staff"] }, map)).toEqual({ user: { email: "a@example.com", root_roles: ["editor"] } });
    expect(withMappedRootRoles({ email: "a@example.com", root_roles: ["Editors", "Marketing"] }, map)).toEqual({ user: { email: "a@example.com" }, unmapped: "Marketing" });
    expect(withMappedRootRoles({ email: "a@example.com", root_roles: ["x", "x"] }, undefined)).toEqual({ user: { email: "a@example.com", root_roles: ["x"] } });
    expect(withMappedRootRoles({ email: "a@example.com", root_roles: [] }, map)).toEqual({ user: { email: "a@example.com" } });
    const plain = { email: "b@example.com" };
    expect(withMappedRootRoles(plain, map).user).toBe(plain);
  });

  it("parses --identity-connection and keeps only mapped identity types", () => {
    expect(parseIdentityConnections(["google=app_01JFAKE:google-main"])).toEqual([{ connection_type: "google", app_id: "app_01JFAKE", connection_slug: "google-main" }]);
    expect(() => parseIdentityConnections(["google=google"])).toThrow(/connection_type=app_id:connection_slug/);

    const skipped = new Map<string, number>();
    const user: ImportUser = { email: "a@example.com", external_identities: [{ connection_type: "google", provider_user_id: "1" }, { connection_type: "github", provider_user_id: "2" }] };
    expect(filterIdentities(user, new Set(["google"]), skipped).external_identities).toEqual([{ connection_type: "google", provider_user_id: "1" }]);
    expect(filterIdentities(user, new Set(), skipped).external_identities).toBeUndefined();
    expect(Object.fromEntries(skipped)).toEqual({ github: 2, google: 1 });
  });

  it("leaves TOTP out without a TOTP app", () => {
    const counter = { totpNotImported: 0 };
    const user: ImportUser = { email: "a@example.com", totp: { secret: "JBSWY3DPEHPK3PXP" } };
    expect(filterTotp(user, true, counter)).toBe(user);
    expect(filterTotp(user, false, counter)).toEqual({ email: "a@example.com" });
    expect(counter.totpNotImported).toBe(1);
  });
});

describe("the report", () => {
  it("counts outcomes, groups failures by code with keys, and says what to do next", () => {
    const report = new ReportBuilder(false, "uimp_1");
    report.addUsers(
      {
        object: "user_import_batch",
        user_import_id: "uimp_1",
        batch: 1,
        dry_run: false,
        counts: { created: 2, updated: 0, skipped: 1, failed: 2 },
        records: [
          { index: 0, key: "auth0|a", outcome: "created", warnings: [{ code: "password_change_will_be_required" }] },
          { index: 1, key: "auth0|b", outcome: "created" },
          { index: 2, key: "auth0|c", outcome: "skipped" },
          { index: 3, key: "auth0|d", outcome: "failed", errors: [{ field: "users[3].email", code: "identifier_conflict", message: "Another user has this email" }] },
          { index: 4, outcome: "failed", errors: [{ code: "identifier_conflict" }] },
        ],
      },
      [{}, {}, {}, {}, { email: "e@example.com" }],
    );
    report.addLocalFailures([{ organization: "o1", member: "auth0|x", code: "role_not_mapped", role: "Billing" }]);
    report.summary = { users: 5, organizations: 0, password_users_without_hash: 3 };
    const data = report.build();

    expect(data.users).toEqual({ created: 2, updated: 0, skipped: 1, failed: 2 });
    expect(data.failures).toEqual([
      { code: "identifier_conflict", kind: "user", count: 2, keys: ["auth0|d", "e@example.com"] },
      { code: "role_not_mapped", kind: "member", count: 1, keys: ["o1/auth0|x (Billing)"] },
    ]);
    expect(data.warnings[0]).toMatchObject({ code: "password_change_will_be_required", count: 1 });
    expect(data.password_users_without_hash).toBe(3);
    expect(data.next_steps.join("\n")).toMatch(/identifier_conflict/);
    expect(data.next_steps.join("\n")).toMatch(/pontive migrate records uimp_1 --outcome failed/);
    expect(data.next_steps.join("\n")).toMatch(/3 password users were exported without a hash/);

    const text = renderReport(data).join("\n");
    expect(text).toContain("Users:         2 created, 0 updated, 1 skipped, 2 failed");
    expect(text).toContain("identifier_conflict (user, 2): auth0|d, e@example.com");
    // No root roles in the file, no line for them.
    expect(text).not.toContain("Root members");
  });

  it("counts root members from the answer, a failed one's warning as a failure and not a user warning", () => {
    const report = new ReportBuilder(false, "uimp_3");
    report.addUsers(
      {
        object: "user_import_batch",
        user_import_id: "uimp_3",
        batch: 1,
        dry_run: false,
        counts: { created: 4, updated: 0, skipped: 0, failed: 0 },
        root_members: { created: 1, updated: 0, skipped: 1, failed: 2 },
        records: [
          { index: 0, key: "s0", outcome: "created", root_member: { outcome: "created", roles: ["editor"] }, warnings: [{ code: "password_change_will_be_required" }] },
          { index: 1, key: "s1", outcome: "skipped", root_member: { outcome: "skipped", roles: ["editor"] } },
          {
            index: 2,
            key: "s2",
            outcome: "created",
            root_member: { outcome: "failed", roles: ["auditor", "editor"] },
            warnings: [{ field: "users[2].root_roles[0]", code: "role_not_found" }],
          },
          { index: 3, key: "s3", outcome: "created", root_member: { outcome: "failed", roles: ["editor"] }, warnings: [{ field: "users[3].root_roles", code: "user_not_active" }] },
        ],
      },
      [{ root_roles: ["editor"] }, { root_roles: ["editor"] }, { root_roles: ["auditor", "editor"] }, { root_roles: ["editor"] }],
    );
    report.addRootFailure("role_not_mapped", "s4", "Marketing");
    const data = report.build();

    expect(data.users).toEqual({ created: 3, updated: 0, skipped: 1, failed: 0 });
    expect(data.root_members).toEqual({ created: 1, updated: 0, skipped: 1, failed: 3 });
    expect(data.failures).toEqual([
      { code: "role_not_found", kind: "root_member", count: 1, keys: ["s2 (auditor)"] },
      { code: "user_not_active", kind: "root_member", count: 1, keys: ["s3"] },
      { code: "role_not_mapped", kind: "root_member", count: 1, keys: ["s4 (Marketing)"] },
    ]);
    // Only the user's own warning: the root member's is not counted twice.
    expect(data.warnings).toEqual([{ code: "password_change_will_be_required", kind: "user", count: 1, keys: ["s0"] }]);
    const steps = data.next_steps.join("\n");
    expect(steps).toMatch(/root roles for root_roles/);
    expect(steps).toMatch(/user_not_active \(root_member\)/);
    expect(steps).toMatch(/role_not_mapped \(root_member\): .*imported without any root role/);
    expect(steps).not.toMatch(/role_not_mapped \(member\)/);
    expect(renderReport(data).join("\n")).toContain("Root members:  1 added, 0 updated, 1 skipped, 3 failed");
  });

  it("reports a failed root member with no warning, and keeps a root warning on a granted one as a warning", () => {
    const report = new ReportBuilder(false, "uimp_4");
    report.addUsers(
      {
        object: "user_import_batch",
        user_import_id: "uimp_4",
        dry_run: false,
        counts: { created: 2, updated: 0, skipped: 0, failed: 0 },
        records: [
          { index: 0, key: "a", outcome: "created", root_member: { outcome: "failed", roles: ["editor"] } },
          { index: 1, key: "b", outcome: "created", root_member: { outcome: "created", roles: ["editor"] }, warnings: [{ field: "users[1].root_roles", code: "something_new" }] },
        ],
      },
      [{ root_roles: ["editor"] }, { root_roles: ["editor"] }],
    );
    const data = report.build();
    expect(data.failures).toEqual([{ code: "root_member_failed", kind: "root_member", count: 1, keys: ["a"] }]);
    expect(data.warnings).toEqual([{ code: "something_new", kind: "root_member", count: 1, keys: ["b"] }]);
  });

  it("in a dry run, counts organizations waiting on users the import creates as pending", () => {
    const report = new ReportBuilder(true, "uimp_2");
    report.addUsers({ object: "b", user_import_id: "uimp_2", dry_run: true, counts: { created: 1, updated: 0, skipped: 0, failed: 0 }, records: [{ index: 0, key: "s1", outcome: "created" }] }, [
      { legacy_subject: "s1" },
    ]);
    const sent: ImportOrganization[] = [
      { external_id: "o1", name: "O", members: [{ legacy_subject: "s1", roles: ["owner"] }] },
      { external_id: "o2", name: "O", members: [{ legacy_subject: "nobody", roles: ["owner"] }] },
    ];
    report.addOrganizations(
      {
        object: "b",
        user_import_id: "uimp_2",
        dry_run: true,
        counts: { created: 0, updated: 0, skipped: 0, failed: 2 },
        records: [
          { index: 0, key: "o1", outcome: "failed", errors: [{ code: "user_not_found" }, { code: "owners_required" }] },
          { index: 1, key: "o2", outcome: "failed", errors: [{ code: "user_not_found" }, { code: "owners_required" }] },
        ],
      },
      sent,
    );
    const data = report.build();
    expect(data.organizations).toMatchObject({ pending_users: 1, failed: 1 });
    expect(data.next_steps.at(-1)).toMatch(/--apply/);
  });
});

describe("the state file", () => {
  it("round-trips, and refuses a state for another version of the file", async () => {
    const dir = tmp();
    const file = join(dir, "users.ndjson");
    await writeFile(file, "");
    const state = {
      version: 1 as const,
      file: "users.ndjson",
      sha256: "aaa",
      run_id: "uimp_1",
      run_fingerprint: "f",
      phase: "organizations" as const,
      users_batches_applied: 4,
      organizations_batches_applied: 0,
      updated_at: "2026-12-02T00:00:00Z",
    };
    await saveState(file, state);
    expect(await loadState(file, "aaa")).toEqual(state);
    await expect(loadState(file, "bbb")).rejects.toMatchObject({ code: "state_mismatch" });
    expect(await loadState(join(dir, "other.ndjson"), "aaa")).toBeUndefined();
  });
});

describe("Firebase hash config", () => {
  it("reads the console's text and Identity Toolkit's JSON", () => {
    const console = `hash_config {\n  algorithm: SCRYPT,\n  base64_signer_key: c2lnbmVy,\n  base64_salt_separator: Bw==,\n  rounds: 8,\n  mem_cost: 14,\n}`;
    expect(parseHashConfig(console)).toEqual({ signer_key: "c2lnbmVy", salt_separator: "Bw==", rounds: 8, mem_cost: 14 });
    expect(parseHashConfig('{"signerKey":"c2lnbmVy","saltSeparator":"Bw==","rounds":8,"memoryCost":14}')).toEqual({ signer_key: "c2lnbmVy", salt_separator: "Bw==", rounds: 8, mem_cost: 14 });
  });

  it("takes the signer key from FIREBASE_SIGNER_KEY and requires every parameter on create", async () => {
    expect(await readHashConfig({ env: {} }, true)).toBeUndefined();
    expect(await readHashConfig({ saltSeparator: "Bw==", rounds: "8", memCost: "14", env: { FIREBASE_SIGNER_KEY: "c2ln" } }, true)).toEqual({
      salt_separator: "Bw==",
      rounds: 8,
      mem_cost: 14,
      signer_key: "c2ln",
    });
    await expect(readHashConfig({ saltSeparator: "Bw==", rounds: "8", memCost: "14", env: {} }, true)).rejects.toThrow(/signer_key/);
    expect(await readHashConfig({ saltSeparator: "Bw==", rounds: "8", memCost: "14", env: {} }, false)).toEqual({ salt_separator: "Bw==", rounds: 8, mem_cost: 14 });
    await expect(readHashConfig({ saltSeparator: "Bw==", rounds: "17", memCost: "14", env: {} }, false)).rejects.toThrow(/1 to 16/);
  });
});

describe("the API client", () => {
  const key = "pontive_sk_sandbox_au_FAKEFAKEFAKEFAKEFAKE0";

  it("finds the region in the key, unless PONTIVE_MGMT_URL overrides it", () => {
    expect(apiBaseUrl({}, key)).toBe("https://api.au.pontive.com");
    expect(apiBaseUrl({}, "pontive_sk_eu_FAKEFAKEFAKEFAKEFAKE0")).toBe("https://api.eu.pontive.com");
    expect(() => apiBaseUrl({}, "pontive_sk_live_au_FAKEFAKEFAKEFAKEFAKE0")).toThrow(/not a Pontive secret key/);
    expect(apiBaseUrl({ PONTIVE_MGMT_URL: "http://localhost:8080/v1/" }, key)).toBe("http://localhost:8080");
    expect(() => apiBaseUrl({}, "sk_live_nope")).toThrow(/not a Pontive secret key/);
  });

  it("requires PONTIVE_SECRET_KEY", () => {
    expect(() => PontiveApi.fromEnv({}, { fetch, sleep: async () => {} })).toThrow(expect.objectContaining({ code: "secret_key_required" }));
  });

  it("sends the key as a bearer, and surfaces the error envelope's code and message without it", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const client = PontiveApi.fromEnv(
      { PONTIVE_SECRET_KEY: key },
      {
        fetch: (async (url: string, init: RequestInit) => {
          seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: init.body ? JSON.parse(String(init.body)) : undefined });
          return new Response(JSON.stringify({ error: { object: "error", type: "conflict_error", code: "user_import_reverted", message: "The run is reverted." } }), { status: 409 });
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    );
    const error = await client.importUsers("uimp_1", [{ email: "a@example.com" }], true).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "user_import_reverted", extra: { status: 409 } });
    expect(String((error as Error).message)).toContain("The run is reverted.");
    expect(JSON.stringify(error)).not.toContain(key);
    expect((error as Error).message).not.toContain(key);
    expect(seen[0]).toEqual({ url: "https://api.au.pontive.com/v1/users/import", auth: `Bearer ${key}`, body: { user_import_id: "uimp_1", dry_run: true, users: [{ email: "a@example.com" }] } });
  });

  it("retries 429 and 503, honouring Retry-After, then gives up with exit code 3", async () => {
    const waits: number[] = [];
    let n = 0;
    const client = new PontiveApi("https://api.test", key, {
      fetch: (async () => {
        n++;
        if (n === 1) return new Response("", { status: 503 });
        if (n === 2) return new Response("", { status: 429, headers: { "retry-after": "7" } });
        return new Response(JSON.stringify({ object: "list", data: [], pagination: { page: 1, limit: 20, total: 0, total_pages: 0 } }), { status: 200 });
      }) as unknown as typeof fetch,
      sleep: async (ms) => void waits.push(ms),
    });
    await client.listRuns();
    expect(waits).toEqual([1000, 7000]);

    const limited = new PontiveApi("https://api.test", key, {
      fetch: (async () => new Response(JSON.stringify({ error: { code: "rate_limited", message: "Slow down." } }), { status: 429, headers: { "retry-after": "3" } })) as unknown as typeof fetch,
      sleep: async () => {},
      retries: 0,
    });
    await expect(limited.getRun("uimp_1")).rejects.toMatchObject({ code: "rate_limited", exitCode: 3, extra: { retry_after: 3 } });
  });
});
