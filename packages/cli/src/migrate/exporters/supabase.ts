/**
 * Supabase, over Postgres: the `auth` schema only, never the app's tables.
 * The connection string comes from SUPABASE_DB_URL (or `--db-url`, which
 * lands in shell history), and needs the `pg` package.
 *
 * Verified against github.com/supabase/auth (master, 2026-11-25) and
 * Supabase's docs, 2026-12-02:
 * - auth.users: id, email, encrypted_password, email_confirmed_at, phone,
 *   phone_confirmed_at, raw_user_meta_data, raw_app_meta_data, created_at,
 *   banned_until, deleted_at, is_anonymous, is_sso_user. A user without a
 *   password has '' or NULL. The hash is bcrypt, cost 10
 *   (internal/crypto/password.go); imported `$argon2…` and `$fbscrypt…`
 *   values can appear too. With GOTRUE_SECURITY_DB_ENCRYPTION_ENCRYPT on, the
 *   column holds a JSON envelope {key_id, alg: "aes-gcm-hkdf", data, nonce}
 *   instead: those are not exported (their users reset by email).
 *   https://supabase.com/docs/guides/auth/password-security
 * - auth.identities: provider_id (the provider's subject; the user id for
 *   the email and phone providers), provider, identity_data, user_id
 *   (migrations/20231117164230_add_id_pkey_identities.up.sql). `azure` is
 *   Microsoft Entra ID.
 * - auth.mfa_factors: factor_type totp|webauthn|phone|recovery_code, status
 *   verified|unverified, secret: plaintext base32 unless DB encryption is on
 *   (the same envelope; not exported). Recovery codes exist since 2026-08 as
 *   argon2id hashes (mfa_recovery_codes): hashes, not codes, so not exported.
 * - Supabase has no guide for leaving it; its Supabase-to-Supabase guide says
 *   hashes carry over as is.
 *   https://supabase.com/docs/guides/troubleshooting/migrating-auth-users-between-projects
 */
import type { ConnectionType, ImportUser, PasswordHash } from "../types";
import { compact, type Exporter, ExportStats, externalIdMode, flagString, identity, isoDate, object, pick, requireEmail, str } from "./common";
import { CliError } from "../../errors";

const PAGE = 1000;

const PROVIDERS: Record<string, ConnectionType | "not_portable"> = {
  google: "google",
  github: "github",
  apple: "apple",
  azure: "not_portable",
};

/** The account's own sign-in methods, not a social identity. */
const OWN = new Set(["email", "phone", "anonymous"]);

export interface SupabaseUserRow {
  id: string;
  email: string | null;
  encrypted_password: string | null;
  email_confirmed_at: Date | string | null;
  phone: string | null;
  phone_confirmed_at: Date | string | null;
  raw_user_meta_data: Record<string, unknown> | null;
  raw_app_meta_data: Record<string, unknown> | null;
  created_at: Date | string | null;
  banned_until: Date | string | null;
}

export interface SupabaseIdentityRow {
  user_id: string;
  provider: string;
  provider_id: string | null;
  identity_data: Record<string, unknown> | null;
}

export interface SupabaseFactorRow {
  user_id: string;
  secret: string | null;
}

function passwordHash(value: string | null, stats: ExportStats): PasswordHash | undefined {
  if (!value) return undefined;
  if (/^\$2[aby]\$/.test(value)) return { hasher: "bcrypt", value };
  if (/^\$argon2(id|i)\$/.test(value)) return { hasher: "argon2", value };
  // Encrypted at rest, or a Firebase hash Supabase imported: not portable from here.
  stats.passwordUsersWithoutHash++;
  return undefined;
}

export function mapSupabaseUser(
  user: SupabaseUserRow,
  identities: SupabaseIdentityRow[],
  factors: SupabaseFactorRow[],
  stats: ExportStats,
  externalId: "legacy" | "none",
  now: Date,
): ImportUser | undefined {
  const meta = user.raw_user_meta_data ?? {};
  const { provider: _p, providers: _ps, ...appMeta } = user.raw_app_meta_data ?? {};

  const external = identities
    .filter((i) => !OWN.has(i.provider) && !i.provider.startsWith("sso:"))
    .map((i) => {
      const subject = i.provider_id ?? str(object(i.identity_data)?.sub);
      return identity(stats, i.provider, PROVIDERS[i.provider], subject, str(object(i.identity_data)?.email));
    })
    .filter((i) => i !== undefined);

  const secret = factors.map((f) => f.secret).find((s) => typeof s === "string" && s !== "");
  let totp: { secret: string } | undefined;
  if (secret && !secret.trimStart().startsWith("{")) totp = { secret };
  else if (factors.length > 0) stats.totpNotExported++;

  const banned = user.banned_until ? new Date(user.banned_until) > now : false;
  // GoTrue stores phones without the leading +.
  const phone = user.phone ? (user.phone.startsWith("+") ? user.phone : `+${user.phone}`) : undefined;

  const row: ImportUser = compact({
    legacy_subject: user.id,
    external_id: externalId === "legacy" ? user.id : undefined,
    email: user.email ?? undefined,
    email_verified: user.email ? user.email_confirmed_at !== null : undefined,
    phone,
    phone_verified: phone ? user.phone_confirmed_at !== null : undefined,
    name: str(meta.full_name) ?? str(meta.name),
    picture: str(meta.avatar_url) ?? str(meta.picture),
    metadata: meta,
    private_metadata: appMeta,
    status: banned ? "deactivated" : undefined,
    created_at: isoDate(user.created_at),
    password_hash: passwordHash(user.encrypted_password, stats),
    totp,
    external_identities: external,
  });

  return requireEmail(stats, row, user.id) ? row : undefined;
}

interface PgClient {
  connect(): Promise<void>;
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
  end(): Promise<void>;
}

export const supabase: Exporter = {
  provider: "supabase",
  sourceType: "supabase",
  summary: "Supabase auth schema over Postgres (SUPABASE_DB_URL, or --db-url); needs the pg package",

  async run(ctx, emit, stats) {
    const flagUrl = flagString(ctx.flags, "db-url");
    if (flagUrl) ctx.warn("--db-url puts the database password in your shell history; prefer SUPABASE_DB_URL.");
    const url = ctx.env.SUPABASE_DB_URL?.trim() || flagUrl;
    if (!url) throw new CliError("provider_credentials_required", "The supabase exporter reads the connection string from SUPABASE_DB_URL (or --db-url).");
    const mode = externalIdMode(ctx.flags);

    const pg = await ctx.load("pg", "pg");
    const Client = pick<new (config: { connectionString: string }) => PgClient>(pg, "Client");
    const client = new Client({ connectionString: url });
    await client.connect();

    try {
      let after = "00000000-0000-0000-0000-000000000000";
      for (;;) {
        const { rows } = await client.query<SupabaseUserRow>(
          `select id, email, encrypted_password, email_confirmed_at, phone, phone_confirmed_at,
                  raw_user_meta_data, raw_app_meta_data, created_at, banned_until
             from auth.users
            where id > $1 and deleted_at is null and not coalesce(is_anonymous, false)
            order by id
            limit ${PAGE}`,
          [after],
        );
        if (rows.length === 0) break;

        const ids = rows.map((r) => r.id);
        const identities = await client.query<SupabaseIdentityRow>(
          "select user_id, provider, provider_id, identity_data from auth.identities where user_id = any($1::uuid[])",
          [ids],
        );
        const factors = await client.query<SupabaseFactorRow>(
          "select user_id, secret from auth.mfa_factors where factor_type = 'totp' and status = 'verified' and user_id = any($1::uuid[])",
          [ids],
        );

        const byUser = <R extends { user_id: string }>(list: R[]) => {
          const map = new Map<string, R[]>();
          for (const r of list) map.set(r.user_id, [...(map.get(r.user_id) ?? []), r]);
          return map;
        };
        const identitiesByUser = byUser(identities.rows);
        const factorsByUser = byUser(factors.rows);

        for (const user of rows) {
          const row = mapSupabaseUser(user, identitiesByUser.get(user.id) ?? [], factorsByUser.get(user.id) ?? [], stats, mode, ctx.now());
          if (!row) continue;
          stats.users++;
          await emit({ kind: "user", user: row });
        }

        after = rows[rows.length - 1].id;
        ctx.info(`Supabase: ${stats.users} users read.`);
        if (rows.length < PAGE) break;
      }
    } finally {
      await client.end();
    }

    stats.notes.push("Supabase has no organizations of its own; the app's tables are not read.");
  },
};
