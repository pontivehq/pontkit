/**
 * Clerk, through the Backend API with the instance's secret key
 * (CLERK_SECRET_KEY), and the dashboard's CSV export for password digests and
 * TOTP secrets (`--csv`).
 *
 * Verified against Clerk's docs and its Backend API OpenAPI document
 * (https://clerk.com/docs/reference/spec/bapi/latest.json, 2026-08-20), 2026-12-02:
 * - GET https://api.clerk.com/v1/users, Bearer secret key: a bare array;
 *   limit 1–500; order_by=+created_at with starting_after=<last user id> is
 *   the paging Clerk's own export guide uses; stop on a short page.
 *   https://clerk.com/docs/guides/development/migrating/export-from-clerk.md
 * - The Backend API never returns password digests: "It can't include password
 *   digests, because the Backend API doesn't return them." Only the dashboard
 *   CSV export has each user's password digest, password hasher and TOTP
 *   secret; it has no metadata and no backup codes. Its column names are not
 *   documented: this reads `id`, `password_digest`, `password_hasher` and
 *   `totp_secret`, the names Clerk's and others' importers use.
 *   https://clerk.com/docs/guides/development/migrating/clerk-to-clerk.md
 * - User: email_addresses[{ id, email_address, verification.status }] with
 *   primary_email_address_id; phone_numbers likewise; public_metadata,
 *   private_metadata (may be null), unsafe_metadata; created_at in
 *   milliseconds (inferred: the spec says "Unix timestamp", its filters say
 *   millisecond precision); banned; password_enabled; totp_enabled;
 *   external_accounts[{ provider, provider_user_id, email_address }].
 *   `provider` is `oauth_google` in the API's examples and `google` in the
 *   SDK's docs; both are read.
 * - GET /v1/organizations and /v1/organizations/{id}/memberships: offset
 *   paging, limit ≤ 500, answer { data, total_count }; a membership has `role`
 *   (`org:admin`, `org:member`, custom `org:…`) and public_user_data.user_id.
 * - Rate limit: 1,000 requests per 10 s in production, 100 in development;
 *   429 with Retry-After. https://clerk.com/docs/guides/how-clerk-works/system-limits.md
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ConnectionType, ImportMember, ImportUser, PasswordHash } from "../types";
import {
  compact,
  type ExportContext,
  type Exporter,
  ExportStats,
  externalIdMode,
  fetchJson,
  flagString,
  identity,
  isoDate,
  object,
  requireEmail,
  requireEnv,
} from "./common";
import { parseCsv } from "./csv";

const BASE = "https://api.clerk.com/v1";
const PAGE = 500;

const PROVIDERS: Record<string, ConnectionType | "not_portable"> = {
  google: "google",
  github: "github",
  apple: "apple",
  microsoft: "not_portable",
};

/** Clerk's `password_hasher` values as spec 46 §6.1 hashers, where the digest is the format that hasher reads. */
const HASHERS: Record<string, string> = {
  bcrypt: "bcrypt",
  argon2i: "argon2",
  argon2id: "argon2",
  bcrypt_sha256_django: "django",
  pbkdf2_sha256_django: "django",
  scrypt_werkzeug: "werkzeug",
  phpass: "wordpress",
  ldap_ssha: "ldap",
};

interface ClerkEmail {
  id: string;
  email_address: string;
  verification?: { status?: string } | null;
}

interface ClerkPhone {
  id: string;
  phone_number: string;
  verification?: { status?: string } | null;
}

export interface ClerkUser {
  id: string;
  external_id?: string | null;
  primary_email_address_id?: string | null;
  email_addresses?: ClerkEmail[];
  primary_phone_number_id?: string | null;
  phone_numbers?: ClerkPhone[];
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  image_url?: string | null;
  has_image?: boolean;
  public_metadata?: Record<string, unknown> | null;
  private_metadata?: Record<string, unknown> | null;
  unsafe_metadata?: Record<string, unknown> | null;
  created_at?: number;
  banned?: boolean;
  password_enabled?: boolean;
  totp_enabled?: boolean;
  external_accounts?: { provider?: string; provider_user_id?: string; email_address?: string }[];
}

export interface ClerkCsvRow {
  password_digest?: string;
  password_hasher?: string;
  totp_secret?: string;
}

export function mapClerkUser(user: ClerkUser, csv: Map<string, ClerkCsvRow>, stats: ExportStats, externalId: "legacy" | "none"): ImportUser | undefined {
  const email = user.email_addresses?.find((e) => e.id === user.primary_email_address_id) ?? user.email_addresses?.[0];
  const phone = user.phone_numbers?.find((p) => p.id === user.primary_phone_number_id);
  const secrets = csv.get(user.id);

  let passwordHash: PasswordHash | undefined;
  if (user.password_enabled) {
    const hasher = HASHERS[secrets?.password_hasher ?? ""];
    if (secrets?.password_digest && hasher) passwordHash = { hasher, value: secrets.password_digest };
    else stats.passwordUsersWithoutHash++;
  }

  let totp: { secret: string } | undefined;
  if (user.totp_enabled) {
    if (secrets?.totp_secret) totp = { secret: secrets.totp_secret };
    else stats.totpNotExported++;
  }

  const external = (user.external_accounts ?? [])
    .map((a) => {
      const provider = (a.provider ?? "").replace(/^oauth_/, "");
      const type = provider.startsWith("custom_") ? "oidc" : PROVIDERS[provider];
      return identity(stats, provider || "unknown", type, a.provider_user_id, a.email_address);
    })
    .filter((i) => i !== undefined);

  const name = [user.first_name, user.last_name].filter(Boolean).join(" ");
  const row: ImportUser = compact({
    legacy_subject: user.id,
    external_id: user.external_id ?? (externalId === "legacy" ? user.id : undefined),
    email: email?.email_address,
    email_verified: email ? email.verification?.status === "verified" : undefined,
    phone: phone?.phone_number,
    phone_verified: phone ? phone.verification?.status === "verified" : undefined,
    username: user.username ?? undefined,
    name: name || undefined,
    given_name: user.first_name ?? undefined,
    family_name: user.last_name ?? undefined,
    // Clerk answers a generated avatar for users without one.
    picture: user.has_image ? (user.image_url ?? undefined) : undefined,
    metadata: user.public_metadata ?? undefined,
    private_metadata: user.private_metadata ?? undefined,
    status: user.banned ? "deactivated" : undefined,
    created_at: isoDate(user.created_at),
    password_hash: passwordHash,
    totp,
    external_identities: external,
  });

  return requireEmail(stats, row, user.id) ? row : undefined;
}

export function readClerkCsv(text: string): Map<string, ClerkCsvRow> {
  const rows = new Map<string, ClerkCsvRow>();
  for (const row of parseCsv(text)) {
    if (!row.id) continue;
    rows.set(row.id, { password_digest: row.password_digest || undefined, password_hasher: row.password_hasher || undefined, totp_secret: row.totp_secret || undefined });
  }
  return rows;
}

async function* users(ctx: ExportContext, auth: Record<string, string>): AsyncGenerator<ClerkUser> {
  let after: string | undefined;
  for (;;) {
    const params = new URLSearchParams({ limit: String(PAGE), order_by: "+created_at" });
    if (after) params.set("starting_after", after);
    const page = await fetchJson<ClerkUser[]>(ctx, `${BASE}/users?${params}`, { headers: auth }, "Clerk users");
    yield* page;
    if (page.length < PAGE) return;
    after = page[page.length - 1].id;
  }
}

async function* offsetPages<T>(ctx: ExportContext, url: string, auth: Record<string, string>, what: string): AsyncGenerator<T> {
  for (let offset = 0; ; offset += PAGE) {
    const sep = url.includes("?") ? "&" : "?";
    const page = await fetchJson<{ data: T[]; total_count: number }>(ctx, `${url}${sep}limit=${PAGE}&offset=${offset}`, { headers: auth }, what);
    yield* page.data;
    if (page.data.length < PAGE || offset + page.data.length >= page.total_count) return;
  }
}

export const clerk: Exporter = {
  provider: "clerk",
  sourceType: "clerk",
  summary: "Clerk Backend API (CLERK_SECRET_KEY); --csv <file> adds the dashboard export's password digests and TOTP secrets",

  async run(ctx, emit, stats) {
    const [secret] = requireEnv(ctx, ["CLERK_SECRET_KEY"], "clerk");
    const auth = { authorization: `Bearer ${secret}` };
    const mode = externalIdMode(ctx.flags);

    const csvFile = flagString(ctx.flags, "csv");
    const csv = csvFile ? readClerkCsv(await readFile(resolve(ctx.cwd, csvFile), "utf8")) : new Map<string, ClerkCsvRow>();
    if (!csvFile) {
      stats.notes.push(
        "No --csv: Clerk's Backend API returns no password digests or TOTP secrets. Export users from the Clerk dashboard and pass the CSV to keep passwords and TOTP.",
      );
    }
    stats.notes.push("unsafe_metadata is not exported: users could write it, so it is not carried into Pontive.");

    for await (const user of users(ctx, auth)) {
      const row = mapClerkUser(user, csv, stats, mode);
      if (!row) continue;
      stats.users++;
      await emit({ kind: "user", user: row });
    }

    if (ctx.flags["skip-organizations"]) return;

    for await (const org of offsetPages<{ id: string; name: string; slug?: string; public_metadata?: Record<string, unknown> | null }>(
      ctx,
      `${BASE}/organizations`,
      auth,
      "Clerk organizations",
    )) {
      const members: ImportMember[] = [];
      for await (const m of offsetPages<{ role: string; public_user_data?: { user_id?: string } }>(
        ctx,
        `${BASE}/organizations/${encodeURIComponent(org.id)}/memberships`,
        auth,
        "Clerk organization memberships",
      )) {
        const userId = object(m.public_user_data)?.user_id;
        if (typeof userId === "string") members.push({ legacy_subject: userId, roles: [m.role] });
      }
      stats.organizations++;
      stats.members += members.length;
      await emit({
        kind: "organization",
        organization: compact({ external_id: org.id, name: org.name, slug: org.slug, metadata: org.public_metadata ?? undefined, members }),
      });
    }
  },
};
