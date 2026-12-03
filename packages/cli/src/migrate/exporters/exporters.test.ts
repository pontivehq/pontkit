import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Line } from "../format";
import { mapAuth0User, readAuth0Hashes, type Auth0User } from "./auth0";
import { mapClerkUser, readClerkCsv, type ClerkUser } from "./clerk";
import { mapCognitoUser } from "./cognito";
import { type ExportContext, ExportStats } from "./common";
import { mapFirebaseUser, standardBase64 } from "./firebase";
import { EXPORTERS, runExport } from "./index";
import { mapSupabaseUser } from "./supabase";

const fixtures = join(__dirname, "..", "fixtures");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");

function context(overrides: Partial<ExportContext> = {}): ExportContext {
  return {
    env: {},
    flags: {},
    cwd: fixtures,
    fetch: async () => new Response(null, { status: 500 }),
    sleep: async () => {},
    info: () => {},
    warn: () => {},
    now: () => new Date("2026-12-02T10:00:00Z"),
    load: async () => {
      throw new Error("no SDK in tests");
    },
    ...overrides,
  };
}

async function collect(provider: string, ctx: ExportContext): Promise<{ lines: Line[]; stats: ExportStats }> {
  const lines: Line[] = [];
  const stats = await runExport(EXPORTERS.get(provider)!, ctx, async (line) => void lines.push(line));
  return { lines, stats };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("auth0", () => {
  const users = fixture("auth0-users.ndjson")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Auth0User);

  it("reads support's hash export, by auth0|_id, string or $oid, bcrypt only", async () => {
    const hashes = await readAuth0Hashes(join(fixtures, "auth0-hashes.ndjson"));
    expect([...hashes.keys()]).toEqual(["auth0|65f2c1aa00000000000000a1"]);
  });

  it("maps a database user with its hash, metadata and legacy id", async () => {
    const stats = new ExportStats();
    const hashes = await readAuth0Hashes(join(fixtures, "auth0-hashes.ndjson"));
    const row = mapAuth0User(users[0], hashes, stats, "legacy");
    expect(row).toEqual({
      legacy_subject: "auth0|65f2c1aa00000000000000a1",
      external_id: "auth0|65f2c1aa00000000000000a1",
      email: "jane@example.com",
      email_verified: true,
      name: "Jane Doe",
      given_name: "Jane",
      family_name: "Doe",
      picture: "https://cdn.example.com/jane.png",
      metadata: { plan: "pro" },
      private_metadata: { crm_id: "C-1009" },
      created_at: "2021-03-01T09:30:00.000Z",
      password_hash: { hasher: "bcrypt", value: hashes.get("auth0|65f2c1aa00000000000000a1") },
    });
    expect(stats.totpNotExported).toBe(1);
  });

  it("maps social identities, numeric ids as strings, and leaves Microsoft out", () => {
    const stats = new ExportStats();
    const row = mapAuth0User(users[1], new Map(), stats, "none");
    expect(row?.external_id).toBeUndefined();
    expect(row?.name).toBeUndefined();
    expect(row?.external_identities).toEqual([
      { connection_type: "google", provider_user_id: "108425932000000000001" },
      { connection_type: "github", provider_user_id: "4242" },
    ]);
    expect(Object.fromEntries(stats.skippedIdentities)).toEqual({ "not_portable:windowslive": 1 });
  });

  it("leaves out a user without an email, and counts password users without a hash", () => {
    const stats = new ExportStats();
    expect(mapAuth0User(users[2], new Map(), stats, "legacy")).toBeUndefined();
    expect(stats.skippedUsers.get("email_required")?.keys).toEqual(["sms|5f00000000000000000000b2"]);
    const blocked = mapAuth0User(users[3], new Map(), stats, "legacy");
    expect(blocked?.status).toBe("deactivated");
    expect(stats.passwordUsersWithoutHash).toBe(1);
  });

  it("runs the export job, gunzips the file, and reads organizations with roles", async () => {
    const calls: string[] = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "https://tenant.example.com/oauth/token") return json({ access_token: "tok" });
      if (url.endsWith("/jobs/users-exports")) {
        const body = JSON.parse(String(init?.body));
        expect(body.format).toBe("json");
        expect(body.fields.length).toBeLessThanOrEqual(30);
        return json({ id: "job_1" });
      }
      if (url.endsWith("/jobs/job_1")) {
        const n = calls.filter((c) => c.endsWith("/jobs/job_1")).length;
        return json(n < 2 ? { status: "processing" } : { status: "completed", location: "https://download.example.com/export.json.gz" });
      }
      if (url === "https://download.example.com/export.json.gz") {
        expect(new Headers(init?.headers).get("authorization")).toBeNull();
        return new Response(gzipSync(fixture("auth0-users.ndjson")));
      }
      if (url.includes("/organizations?take=100")) return json({ organizations: [{ id: "org_1", name: "acme", display_name: "Acme Corp", metadata: { tier: "gold" } }] });
      if (url.includes("/organizations/org_1/members")) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
        return url.includes("from=")
          ? json({ members: [{ user_id: "google-oauth2|108425932000000000001", roles: [] }] })
          : json({ members: [{ user_id: "auth0|65f2c1aa00000000000000a1", roles: [{ id: "rol_1", name: "Admin" }] }], next: "cursor2" });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const { lines, stats } = await collect(
      "auth0",
      context({ fetch, env: { AUTH0_DOMAIN: "https://tenant.example.com/", AUTH0_CLIENT_ID: "id", AUTH0_CLIENT_SECRET: "secret" }, flags: { hashes: "auth0-hashes.ndjson" } }),
    );

    expect(lines[0]).toMatchObject({ kind: "header", header: { format: "pontive-users/v1", source_type: "auth0" } });
    expect(lines.filter((l) => l.kind === "user")).toHaveLength(3);
    expect(lines.find((l) => l.kind === "organization")).toEqual({
      kind: "organization",
      organization: {
        external_id: "org_1",
        name: "Acme Corp",
        slug: "acme",
        metadata: { tier: "gold" },
        members: [
          { legacy_subject: "auth0|65f2c1aa00000000000000a1", roles: ["Admin"] },
          { legacy_subject: "google-oauth2|108425932000000000001", roles: [] },
        ],
      },
    });
    expect(lines.at(-1)).toEqual({ kind: "summary", summary: { users: 3, organizations: 1, password_users_without_hash: 1 } });
    expect(stats.members).toBe(2);
  });

  it("needs its credentials from the environment", async () => {
    await expect(collect("auth0", context())).rejects.toMatchObject({ code: "provider_credentials_required" });
  });
});

describe("clerk", () => {
  const users = JSON.parse(fixture("clerk-users.json")) as ClerkUser[];
  const csv = readClerkCsv(fixture("clerk-export.csv"));

  it("reads the dashboard CSV, quoted fields included", () => {
    expect(csv.get("user_2aFAKE000000000000000001")).toMatchObject({ password_hasher: "bcrypt", totp_secret: "JBSWY3DPEHPK3PXP" });
    expect(csv.get("user_2aFAKE000000000000000002")).toMatchObject({ password_digest: "md5digest,with,commas", password_hasher: "md5" });
  });

  it("maps the primary email, metadata without unsafe_metadata, the digest, TOTP and identities", () => {
    const stats = new ExportStats();
    const row = mapClerkUser(users[0], csv, stats, "legacy");
    expect(row).toEqual({
      legacy_subject: "user_2aFAKE000000000000000001",
      external_id: "user_2aFAKE000000000000000001",
      email: "ada@example.com",
      email_verified: true,
      username: "ada",
      name: "Ada Lovelace",
      given_name: "Ada",
      family_name: "Lovelace",
      metadata: { plan: "team" },
      private_metadata: { stripe: "cus_FAKE" },
      created_at: "2023-11-14T22:13:20.000Z",
      password_hash: { hasher: "bcrypt", value: csv.get("user_2aFAKE000000000000000001")!.password_digest },
      totp: { secret: "JBSWY3DPEHPK3PXP" },
      external_identities: [
        { connection_type: "google", provider_user_id: "1170000000000000000001", email: "ada@example.com" },
        { connection_type: "oidc", provider_user_id: "00u1fake", email: "ada@example.com" },
      ],
    });
    expect(Object.fromEntries(stats.skippedIdentities)).toEqual({ "not_portable:microsoft": 1 });
  });

  it("keeps the customer's own external_id, and counts a digest with an unsupported hasher as no hash", () => {
    const stats = new ExportStats();
    const row = mapClerkUser(users[1], csv, stats, "legacy");
    expect(row).toMatchObject({ external_id: "cust-42", status: "deactivated", phone: "+15555550100", phone_verified: true, email_verified: false, picture: "https://img.clerk.com/bob" });
    expect(row?.password_hash).toBeUndefined();
    expect(stats.passwordUsersWithoutHash).toBe(1);
  });

  it("pages users by starting_after and organizations by offset", async () => {
    const urls: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.startsWith("https://api.clerk.com/v1/users?")) return json(url.includes("starting_after") ? [] : users);
      if (url.startsWith("https://api.clerk.com/v1/organizations?")) return json({ data: [{ id: "org_c1", name: "Acme", slug: "acme", public_metadata: {} }], total_count: 1 });
      if (url.includes("/organizations/org_c1/memberships")) {
        return json({ data: [{ role: "org:admin", public_user_data: { user_id: "user_2aFAKE000000000000000001" } }], total_count: 1 });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const { lines } = await collect("clerk", context({ fetch, env: { CLERK_SECRET_KEY: "sk_test_fake" } }));
    expect(urls[0]).toContain("order_by=%2Bcreated_at");
    expect(lines.filter((l) => l.kind === "user")).toHaveLength(2);
    expect(lines.find((l) => l.kind === "organization")).toEqual({
      kind: "organization",
      organization: { external_id: "org_c1", name: "Acme", slug: "acme", members: [{ legacy_subject: "user_2aFAKE000000000000000001", roles: ["org:admin"] }] },
    });
  });

  it("retries a 429 after Retry-After", async () => {
    let n = 0;
    const waits: number[] = [];
    const fetch = (async () => (n++ === 0 ? new Response(null, { status: 429, headers: { "retry-after": "2" } }) : json([]))) as unknown as typeof globalThis.fetch;
    await collect("clerk", context({ fetch, env: { CLERK_SECRET_KEY: "sk" }, flags: { "skip-organizations": true }, sleep: async (ms) => void waits.push(ms) }));
    expect(waits).toEqual([2000]);
  });
});

describe("supabase", () => {
  const base = {
    id: "8f0c0000-0000-4000-8000-000000000001",
    email: "lin@example.com",
    encrypted_password: "$2a$10$FAKEFAKEFAKEFAKEFAKEFuOnlyATestFixtureNotARealHashZZZZZ",
    email_confirmed_at: "2024-01-01T00:00:00Z",
    phone: "61400000001",
    phone_confirmed_at: null,
    raw_user_meta_data: { full_name: "Lin Wu", avatar_url: "https://cdn.example.com/lin.png" },
    raw_app_meta_data: { provider: "email", providers: ["email", "google"], role: "editor" },
    created_at: "2024-01-01T00:00:00Z",
    banned_until: null,
  };

  it("maps a user with bcrypt, a plaintext TOTP secret and a Google identity", () => {
    const stats = new ExportStats();
    const row = mapSupabaseUser(
      base,
      [
        { user_id: base.id, provider: "email", provider_id: base.id, identity_data: { sub: base.id } },
        { user_id: base.id, provider: "google", provider_id: "117000000000000000002", identity_data: { sub: "117000000000000000002", email: "lin@example.com" } },
        { user_id: base.id, provider: "azure", provider_id: "pairwise", identity_data: {} },
      ],
      [{ user_id: base.id, secret: "JBSWY3DPEHPK3PXP" }],
      stats,
      "legacy",
      new Date("2026-12-02T00:00:00Z"),
    );
    expect(row).toEqual({
      legacy_subject: base.id,
      external_id: base.id,
      email: "lin@example.com",
      email_verified: true,
      phone: "+61400000001",
      phone_verified: false,
      name: "Lin Wu",
      picture: "https://cdn.example.com/lin.png",
      metadata: base.raw_user_meta_data,
      private_metadata: { role: "editor" },
      created_at: "2024-01-01T00:00:00.000Z",
      password_hash: { hasher: "bcrypt", value: base.encrypted_password },
      totp: { secret: "JBSWY3DPEHPK3PXP" },
      external_identities: [{ connection_type: "google", provider_user_id: "117000000000000000002", email: "lin@example.com" }],
    });
  });

  it("does not export values encrypted at rest, and reads a ban", () => {
    const stats = new ExportStats();
    const encrypted = '{"key_id":"k1","alg":"aes-gcm-hkdf","data":"AAAA","nonce":"BBBB"}';
    const row = mapSupabaseUser({ ...base, encrypted_password: encrypted, banned_until: "2999-01-01T00:00:00Z" }, [], [{ user_id: base.id, secret: encrypted }], stats, "none", new Date());
    expect(row?.password_hash).toBeUndefined();
    expect(row?.totp).toBeUndefined();
    expect(row?.status).toBe("deactivated");
    expect(stats.passwordUsersWithoutHash).toBe(1);
    expect(stats.totpNotExported).toBe(1);
  });

  it("pages auth.users by id through pg and closes the connection", async () => {
    const queries: string[] = [];
    let ended = false;
    class Client {
      async connect() {}
      async query(text: string, values: unknown[]) {
        queries.push(text);
        if (text.includes("from auth.users")) return { rows: values[0] === "00000000-0000-0000-0000-000000000000" ? [base] : [] };
        return { rows: [] };
      }
      async end() {
        ended = true;
      }
    }
    const { lines } = await collect("supabase", context({ env: { SUPABASE_DB_URL: "postgres://fake" }, load: async () => ({ default: { Client } }) }));
    expect(lines.filter((l) => l.kind === "user")).toHaveLength(1);
    expect(queries.some((q) => /app|public\./.test(q.replace(/raw_app_meta_data/g, "")))).toBe(false);
    expect(ended).toBe(true);
  });
});

describe("firebase", () => {
  it("maps scrypt hashes to standard base64, provider data, and claims", () => {
    const stats = new ExportStats();
    const row = mapFirebaseUser(
      {
        uid: "fbUid000000000000000000001",
        email: "kim@example.com",
        emailVerified: true,
        displayName: "Kim",
        metadata: { creationTime: "Sat, 03 Feb 2001 04:05:06 GMT" },
        customClaims: { admin: true },
        providerData: [
          { providerId: "password", uid: "kim@example.com" },
          { providerId: "google.com", uid: "117000000000000000003", email: "kim@example.com" },
          { providerId: "oidc.okta", uid: "00u2fake" },
          { providerId: "facebook.com", uid: "fb1" },
        ],
        passwordHash: "ab-_cd",
        passwordSalt: "c2FsdA",
        multiFactor: { enrolledFactors: [{ factorId: "totp" }] },
      },
      stats,
      "legacy",
    );
    expect(row).toMatchObject({
      legacy_subject: "fbUid000000000000000000001",
      created_at: "2001-02-03T04:05:06.000Z",
      private_metadata: { admin: true },
      password_hash: { hasher: "firebase_scrypt", value: "ab+/cd==", salt: "c2FsdA==" },
      external_identities: [
        { connection_type: "google", provider_user_id: "117000000000000000003", email: "kim@example.com" },
        { connection_type: "oidc", provider_user_id: "00u2fake" },
      ],
    });
    expect(Object.fromEntries(stats.skippedIdentities)).toEqual({ "unsupported:facebook.com": 1 });
    expect(stats.totpNotExported).toBe(1);
  });

  it("treats the redacted placeholder as no hash, and leaves phone-only users out", () => {
    const stats = new ExportStats();
    const row = mapFirebaseUser({ uid: "u2", email: "a@example.com", providerData: [{ providerId: "password", uid: "a@example.com" }], passwordHash: "UkVEQUNURUQ=", passwordSalt: "x" }, stats, "legacy");
    expect(row?.password_hash).toBeUndefined();
    expect(stats.passwordUsersWithoutHash).toBe(1);
    expect(mapFirebaseUser({ uid: "u3", phoneNumber: "+15555550101", providerData: [{ providerId: "phone", uid: "+15555550101" }] }, stats, "legacy")).toBeUndefined();
    expect(stats.skippedUsers.get("email_required")?.keys).toEqual(["u3"]);
  });

  it("pages listUsers through firebase-admin", async () => {
    const tokens: (string | undefined)[] = [];
    const auth = {
      listUsers: async (_max: number, token?: string) => {
        tokens.push(token);
        return token ? { users: [{ uid: "b", email: "b@example.com" }] } : { users: [{ uid: "a", email: "a@example.com" }], pageToken: "next" };
      },
    };
    const load = async (specifier: string) =>
      specifier === "firebase-admin/app" ? { initializeApp: () => ({}), applicationDefault: () => ({}) } : { default: { getAuth: () => auth } };
    const { lines } = await collect("firebase", context({ env: { GOOGLE_APPLICATION_CREDENTIALS: "/fake.json" }, load }));
    expect(tokens).toEqual([undefined, "next"]);
    expect(lines.filter((l) => l.kind === "user")).toHaveLength(2);
  });

  it("standardBase64 pads and swaps the URL-safe alphabet", () => {
    expect(standardBase64("-_8")).toBe("+/8=");
  });
});

describe("cognito", () => {
  it("maps attributes, groups, federated identities, and counts password users", () => {
    const stats = new ExportStats();
    const row = mapCognitoUser(
      {
        Username: "Google_117000000000000000004",
        Enabled: true,
        UserStatus: "EXTERNAL_PROVIDER",
        UserCreateDate: new Date("2023-05-05T00:00:00Z"),
        Attributes: [
          { Name: "sub", Value: "c0ffee00-0000-4000-8000-000000000004" },
          { Name: "email", Value: "max@example.com" },
          { Name: "email_verified", Value: "true" },
          { Name: "custom:tenant", Value: "t-9" },
          {
            Name: "identities",
            Value: JSON.stringify([
              { userId: "117000000000000000004", providerName: "Google", providerType: "Google", primary: true, dateCreated: 1683244800000 },
              { userId: "max@example.com", providerName: "MyOIDC", providerType: "OIDC", primary: "false", dateCreated: "1683244800000" },
              { userId: "fb-77", providerName: "Facebook", providerType: "Facebook" },
            ]),
          },
        ],
      },
      ["admins"],
      stats,
      "legacy",
    );
    expect(row).toEqual({
      legacy_subject: "c0ffee00-0000-4000-8000-000000000004",
      external_id: "c0ffee00-0000-4000-8000-000000000004",
      email: "max@example.com",
      email_verified: true,
      metadata: { cognito_groups: ["admins"] },
      root_roles: ["admins"],
      private_metadata: { tenant: "t-9" },
      created_at: "2023-05-05T00:00:00.000Z",
      external_identities: [{ connection_type: "google", provider_user_id: "117000000000000000004" }],
    });
    expect(stats.passwordUsersWithoutHash).toBe(0);
    const ungrouped = mapCognitoUser({ Username: "u", UserStatus: "CONFIRMED", Attributes: [{ Name: "sub", Value: "s" }, { Name: "email", Value: "u@example.com" }] }, [], stats, "legacy");
    expect(stats.passwordUsersWithoutHash).toBe(1);
    expect(ungrouped).not.toHaveProperty("root_roles");
    expect(ungrouped).not.toHaveProperty("metadata");
  });

  it("lists groups, skips Cognito's own, then pages users", async () => {
    const sent: string[] = [];
    class Cmd {
      constructor(
        readonly name: string,
        readonly input: Record<string, unknown>,
      ) {}
    }
    const sdk = {
      CognitoIdentityProviderClient: class {
        constructor(readonly config: Record<string, unknown>) {
          expect(config.region).toBe("us-east-1");
        }
        async send(cmd: Cmd) {
          sent.push(cmd.name);
          if (cmd.name === "ListGroups") return { Groups: [{ GroupName: "us-east-1_Pool_Google" }, { GroupName: "admins" }] };
          if (cmd.name === "ListUsersInGroup") return { Users: [{ Username: "u1" }] };
          return cmd.input.PaginationToken
            ? { Users: [] }
            : { Users: [{ Username: "u1", UserStatus: "CONFIRMED", Attributes: [{ Name: "sub", Value: "s1" }, { Name: "email", Value: "u1@example.com" }] }], PaginationToken: "t" };
        }
      },
      ListUsersCommand: class extends Cmd {
        constructor(input: Record<string, unknown>) {
          super("ListUsers", input);
        }
      },
      ListGroupsCommand: class extends Cmd {
        constructor(input: Record<string, unknown>) {
          super("ListGroups", input);
        }
      },
      ListUsersInGroupCommand: class extends Cmd {
        constructor(input: Record<string, unknown>) {
          super("ListUsersInGroup", input);
        }
      },
    };
    const { lines } = await collect("cognito", context({ flags: { "user-pool-id": "us-east-1_Pool" }, load: async () => sdk }));
    expect(sent).toEqual(["ListGroups", "ListUsersInGroup", "ListUsers", "ListUsers"]);
    expect(lines.find((l) => l.kind === "user")).toMatchObject({ user: { metadata: { cognito_groups: ["admins"] }, root_roles: ["admins"] } });
  });
});
