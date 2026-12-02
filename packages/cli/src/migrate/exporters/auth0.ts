/**
 * Auth0, through the Management API with a machine-to-machine application's
 * credentials (AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET).
 *
 * Verified against Auth0's docs, 2026-12-02:
 * - Token: POST https://{domain}/oauth/token, client_credentials, audience
 *   https://{domain}/api/v2/. Scopes: read:users, read:organizations,
 *   read:organization_members, read:organization_member_roles.
 *   https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens/get-management-api-access-tokens-for-production
 * - Users: the export job, POST /api/v2/jobs/users-exports { format: "json",
 *   fields: [{ name }] (at most 30), connection_id? }; poll GET /api/v2/jobs/{id}
 *   until `status` is completed, then GET `location` (valid 60 s; re-read the
 *   job for a fresh one). "json" is NDJSON; the file is gzipped (.json.gz, per
 *   Auth0 support, not the docs page). Not on the Free plan; job data kept 24 h.
 *   https://auth0.com/docs/api/management/v2/jobs/post-users-exports
 *   https://auth0.com/docs/manage-users/user-migration/bulk-user-exports
 * - identities[]: { connection, provider, user_id (string or integer), isSocial }.
 *   Providers: google-oauth2, github, apple, windowslive (Microsoft account),
 *   waad (Entra), oidc, auth0 (database), email/sms (passwordless), …
 *   https://auth0.com/docs/manage-users/user-accounts/user-profiles/user-profile-structure
 * - Organizations: GET /api/v2/organizations and /organizations/{id}/members
 *   with checkpoint paging (from, take ≤ 100, answer { next, … }); members'
 *   roles only with fields=roles (directly assigned roles).
 *   https://auth0.com/docs/api/management/v2/organizations/get-organizations
 *   https://auth0.com/docs/api/management/v2/organizations/get-organization-members
 * - Password hashes: only by a support case (not Free), delivered PGP-encrypted;
 *   decrypted, NDJSON with `_id` (a string, or { "$oid" }), `email`,
 *   `connection`, `passwordHash` ($2b$10$… bcrypt). The user's id is
 *   `auth0|{_id}` for database users. The same case can include MFA secrets,
 *   in a format Auth0 does not document, so they are not read: those users
 *   enroll TOTP again.
 *   https://auth0.com/docs/manage-users/user-migration/export-password-hashes-and-mfa-secrets
 *   https://support.auth0.com/center/s/article/How-to-Use-the-Password-Hashes-Export-from-Auth0
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { CliError } from "../../errors";
import type { ConnectionType, ImportMember, ImportUser } from "../types";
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
  str,
} from "./common";

const FIELDS = [
  "user_id",
  "email",
  "email_verified",
  "phone_number",
  "phone_verified",
  "username",
  "name",
  "given_name",
  "family_name",
  "picture",
  "locale",
  "created_at",
  "blocked",
  "identities",
  "user_metadata",
  "app_metadata",
  "multifactor",
];

const PROVIDERS: Record<string, ConnectionType | "not_portable"> = {
  "google-oauth2": "google",
  github: "github",
  apple: "apple",
  oidc: "oidc",
  windowslive: "not_portable",
  waad: "not_portable",
};

/** Identities that are the user's Auth0 account itself, not a social sign-in. */
const OWN = new Set(["auth0", "email", "sms"]);

interface Auth0Identity {
  provider?: string;
  user_id?: string | number;
  connection?: string;
  isSocial?: boolean;
  profileData?: { email?: string };
}

export interface Auth0User {
  user_id: string;
  email?: string;
  email_verified?: boolean;
  phone_number?: string;
  phone_verified?: boolean;
  username?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  locale?: string;
  created_at?: string;
  blocked?: boolean;
  identities?: Auth0Identity[];
  user_metadata?: Record<string, unknown>;
  app_metadata?: Record<string, unknown>;
  multifactor?: string[];
}

/** Auth0's user as a Pontive row. `hashes` is the support export, keyed by user id. */
export function mapAuth0User(user: Auth0User, hashes: Map<string, string>, stats: ExportStats, externalId: "legacy" | "none"): ImportUser | undefined {
  const identities = user.identities ?? [];
  const isPasswordUser = identities.some((i) => i.provider === "auth0");
  const hash = hashes.get(user.user_id);

  const external = identities
    .filter((i) => !OWN.has(i.provider ?? ""))
    .map((i) => identity(stats, i.provider ?? "unknown", PROVIDERS[i.provider ?? ""], i.user_id, i.profileData?.email))
    .filter((i) => i !== undefined);

  if (isPasswordUser && !hash) stats.passwordUsersWithoutHash++;
  if (user.multifactor?.includes("guardian") || user.multifactor?.includes("google-authenticator")) stats.totpNotExported++;

  // A name Auth0 filled in from the email is not one the user gave.
  const name = user.name && user.name !== user.email ? user.name : undefined;

  const row: ImportUser = compact({
    legacy_subject: user.user_id,
    external_id: externalId === "legacy" ? user.user_id : undefined,
    email: user.email,
    email_verified: user.email_verified,
    phone: user.phone_number,
    phone_verified: user.phone_number ? user.phone_verified : undefined,
    username: user.username,
    name,
    given_name: user.given_name,
    family_name: user.family_name,
    picture: user.picture,
    locale: user.locale,
    metadata: user.user_metadata,
    private_metadata: user.app_metadata,
    status: user.blocked ? "deactivated" : undefined,
    created_at: isoDate(user.created_at),
    password_hash: hash ? { hasher: "bcrypt", value: hash } : undefined,
    external_identities: external,
  });

  return requireEmail(stats, row, user.user_id) ? row : undefined;
}

/**
 * Reads Auth0 support's password hash export (decrypted): NDJSON, one user per
 * line. Lines without a bcrypt hash are ignored.
 */
export async function readAuth0Hashes(path: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  for await (const text of rl) {
    n++;
    if (text.trim() === "") continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new CliError("invalid_file", `--hashes line ${n} is not JSON. Decrypt the export (gpg --decrypt) before passing it.`);
    }
    const rawId = row._id;
    const id = typeof rawId === "string" ? rawId : str(object(rawId)?.$oid);
    const hash = str(row.passwordHash);
    if (!id || !hash || !/^\$2[aby]\$/.test(hash)) continue;
    hashes.set(id.includes("|") ? id : `auth0|${id}`, hash);
  }
  return hashes;
}

async function token(ctx: ExportContext, domain: string, clientId: string, clientSecret: string): Promise<string> {
  const answer = await fetchJson<{ access_token: string }>(
    ctx,
    `https://${domain}/oauth/token`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, audience: `https://${domain}/api/v2/` }),
    },
    "Auth0 token",
  );
  return answer.access_token;
}

/** Runs the users export job and reads its file. */
async function exportUsers(ctx: ExportContext, base: string, auth: Record<string, string>): Promise<AsyncIterable<Auth0User>> {
  const connection = flagString(ctx.flags, "connection");
  const job = await fetchJson<{ id: string }>(
    ctx,
    `${base}/jobs/users-exports`,
    {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ format: "json", fields: FIELDS.map((name) => ({ name })), ...(connection ? { connection_id: connection } : {}) }),
    },
    "Auth0 users export",
  );
  ctx.info(`Auth0 export job ${job.id} started.`);

  let location: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const status = await fetchJson<{ status: string; location?: string; percentage_done?: number }>(ctx, `${base}/jobs/${job.id}`, { headers: auth }, "Auth0 export job");
    if (status.status === "completed" && status.location) {
      location = status.location;
      break;
    }
    if (status.status === "failed") throw new CliError("provider_error", `Auth0 export job ${job.id} failed.`);
    if (attempt % 5 === 0) ctx.info(`Auth0 export job ${status.status}${status.percentage_done !== undefined ? `, ${status.percentage_done}%` : ""}.`);
    await ctx.sleep(Math.min(10_000, 2000 + attempt * 500), ctx.signal);
  }

  // The link is a signed URL: no Authorization header.
  const response = await ctx.fetch(location, { signal: ctx.signal });
  if (!response.ok) throw new CliError("provider_error", `Downloading the Auth0 export answered ${response.status}.`);
  let bytes = Buffer.from(await response.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);

  const lines = bytes.toString("utf8").split("\n");
  return (async function* () {
    for (const line of lines) if (line.trim() !== "") yield JSON.parse(line) as Auth0User;
  })();
}

interface Page<K extends string, T> {
  next?: string;
  [key: string]: T[] | string | undefined;
}

async function* checkpoint<T>(ctx: ExportContext, url: string, key: string, auth: Record<string, string>, what: string): AsyncGenerator<T> {
  let from: string | undefined;
  do {
    const sep = url.includes("?") ? "&" : "?";
    const page = await fetchJson<Page<string, T>>(ctx, `${url}${sep}take=100${from ? `&from=${encodeURIComponent(from)}` : ""}`, { headers: auth }, what);
    yield* (page[key] as T[] | undefined) ?? [];
    from = page.next;
  } while (from);
}

export const auth0: Exporter = {
  provider: "auth0",
  sourceType: "auth0",
  summary: "Auth0 Management API (AUTH0_DOMAIN, AUTH0_CLIENT_ID, AUTH0_CLIENT_SECRET); --hashes <file> merges support's password hash export",

  async run(ctx, emit, stats) {
    const [domain, clientId, clientSecret] = requireEnv(ctx, ["AUTH0_DOMAIN", "AUTH0_CLIENT_ID", "AUTH0_CLIENT_SECRET"], "auth0");
    const host = domain.replace(/^https?:\/\//, "").replace(/\/+$/, "");
    const base = `https://${host}/api/v2`;
    const mode = externalIdMode(ctx.flags);

    const hashesFile = flagString(ctx.flags, "hashes");
    const hashes = hashesFile ? await readAuth0Hashes(resolve(ctx.cwd, hashesFile)) : new Map<string, string>();
    if (hashesFile) ctx.info(`Read ${hashes.size} password hashes.`);
    else stats.notes.push("No --hashes file: Auth0 password users are exported without their hash and reset by email. Auth0 support provides the hash export on paid plans.");

    const auth = { authorization: `Bearer ${await token(ctx, host, clientId, clientSecret)}` };

    for await (const user of await exportUsers(ctx, base, auth)) {
      const row = mapAuth0User(user, hashes, stats, mode);
      if (!row) continue;
      stats.users++;
      await emit({ kind: "user", user: row });
    }

    if (ctx.flags["skip-organizations"]) return;

    for await (const org of checkpoint<{ id: string; name: string; display_name?: string; metadata?: Record<string, unknown> }>(
      ctx,
      `${base}/organizations`,
      "organizations",
      auth,
      "Auth0 organizations",
    )) {
      const members: ImportMember[] = [];
      for await (const member of checkpoint<{ user_id: string; roles?: { id: string; name: string }[] }>(
        ctx,
        `${base}/organizations/${encodeURIComponent(org.id)}/members?fields=user_id,roles&include_fields=true`,
        "members",
        auth,
        "Auth0 organization members",
      )) {
        members.push({ legacy_subject: member.user_id, roles: (member.roles ?? []).map((r) => r.name) });
      }

      stats.organizations++;
      stats.members += members.length;
      await emit({
        kind: "organization",
        organization: compact({ external_id: org.id, name: org.display_name ?? org.name, slug: org.name, metadata: org.metadata, members }),
      });
    }
  },
};
