/**
 * The shapes of spec 46's import API (§5, §11), as the CLI sends and reads
 * them. A line of the `pontive-users/v1` file is one of these objects with a
 * `kind` beside its fields.
 */

/** §6.1. `value` is the hash as the source exports it. */
export interface PasswordHash {
  hasher: string;
  value: string;
  salt?: string;
  /** Per hasher (§6.1), plus `normalize: "" | "nfkc"` applied to the password before hashing. */
  params?: Record<string, unknown> & { normalize?: "" | "nfkc" };
}

/** §7. */
export interface Totp {
  secret: string;
  recovery_codes?: string[];
}

/** The connection types an external identity can name (§8.2). */
export type ConnectionType = "google" | "github" | "apple" | "oidc" | "microsoft" | "entra";

/** §8.2. */
export interface ExternalIdentity {
  connection_type: ConnectionType | string;
  provider_user_id: string;
  email?: string;
}

/** `ImportUsers`'s user object (§5.2). */
export interface ImportUser {
  legacy_subject?: string;
  email?: string;
  email_verified?: boolean;
  phone?: string;
  phone_verified?: boolean;
  username?: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  locale?: string;
  external_id?: string;
  metadata?: Record<string, unknown>;
  private_metadata?: Record<string, unknown>;
  status?: "active" | "deactivated";
  created_at?: string;
  password?: string;
  password_hash?: PasswordHash;
  totp?: Totp;
  external_identities?: ExternalIdentity[];
  /**
   * The user's roles on the instance root: role keys of the `root` type, at
   * most 20. In the file, as the source names them; `import` maps them
   * through `--role-map` and sends them with the user, and the server makes
   * the imported user a root member with them in the same batch. A batch
   * carrying any needs `sys:root:grant` on the root.
   */
  root_roles?: string[];
}

/** One member of an imported organization: exactly one user reference (§5.3). */
export interface ImportMember {
  user_id?: string;
  user_external_id?: string;
  legacy_subject?: string;
  roles: string[];
}

/** `ImportOrganizations`'s organization object (§5.3). */
export interface ImportOrganization {
  external_id: string;
  name: string;
  slug?: string;
  metadata?: Record<string, unknown>;
  members: ImportMember[];
}

export interface IdentityConnection {
  connection_type: string;
  app_id: string;
  connection_slug: string;
}

/** A run's options (§5.1). */
export interface RunOptions {
  on_existing: "skip" | "update";
  password_policy_violation: "require_change" | "allow";
  identity_connections: IdentityConnection[];
  /** The apps whose TOTP issuer an imported secret is stored under; a row with `totp` fails `totp_apps_required` without one. */
  totp_app_ids: string[];
  emit_events: boolean;
}

export interface RowIssue {
  field?: string;
  code: string;
  message?: string;
}

export interface BatchRecord {
  index: number;
  key?: string;
  outcome: "created" | "updated" | "skipped" | "failed";
  user_id?: string;
  organization_id?: string;
  /**
   * The root membership of a user row sent with `root_roles`, absent for a
   * failed row. `failed` comes with a warning on the record whose field is
   * `users[i].root_roles` or `users[i].root_roles[j]`; the user is imported
   * all the same. In a dry run, what would happen. A server that does not
   * grant root roles in the import never answers it.
   */
  root_member?: { outcome: BatchRecord["outcome"]; roles: string[] };
  warnings?: RowIssue[];
  errors?: RowIssue[];
}

export interface BatchCounts {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

/** The answer to a batch (§5.2, §5.3). */
export interface BatchAnswer {
  object: string;
  user_import_id: string;
  batch?: number;
  dry_run: boolean;
  counts: BatchCounts;
  /** User batches: the records' `root_member` outcomes counted. */
  root_members?: BatchCounts;
  records: BatchRecord[];
}

/** An import run (§4.5). */
export interface UserImport {
  object: "user_import";
  id: string;
  name: string;
  migration_source_id?: string | null;
  status: "open" | "reverting" | "reverted";
  options: RunOptions;
  counts: Record<string, number>;
  created_at: string;
  updated_at?: string;
  last_batch_at?: string | null;
  reverted_at?: string | null;
}

/** A record of an applied row (§4.5). */
export interface ImportRecord {
  id?: string;
  kind: "user" | "organization";
  batch: number;
  index: number;
  key: string;
  outcome: BatchRecord["outcome"];
  user_id?: string | null;
  organization_id?: string | null;
  /** A user row sent with `root_roles`: the root membership the import gave the user. */
  root_member?: { outcome: BatchRecord["outcome"]; roles: string[] } | null;
  errors?: RowIssue[];
  reverted?: boolean;
  created_at?: string;
}

/** §5.5. */
export interface RevertAnswer {
  object: "user_import_revert";
  dry_run: boolean;
  users_deleted: number;
  organizations_deleted: number;
  kept: { user_id?: string; organization_id?: string; reason: string }[];
  remaining: number;
}

/** The written form of Firebase's project scrypt parameters (§11.2). */
export interface FirebaseScryptConfig {
  signer_key?: string;
  salt_separator: string;
  rounds: number;
  mem_cost: number;
}

/** §11.2. The signer key is never answered, only its preview. */
export interface MigrationSource {
  object: "migration_source";
  id: string;
  name: string;
  source_type: string;
  hash_config: { firebase_scrypt?: Omit<FirebaseScryptConfig, "signer_key"> & { signer_key_preview?: string } | null };
  imported_passwords?: number;
  created_at: string;
  updated_at?: string;
}

/** The list envelope (D9): page-numbered. */
export interface ListPage<T> {
  object: "list";
  data: T[];
  pagination: { page: number; limit: number; total: number; total_pages: number };
}

export const SOURCE_TYPES = [
  "auth0",
  "clerk",
  "supabase",
  "lovable_cloud",
  "firebase",
  "cognito",
  "nextauth",
  "better_auth",
  "replit_auth",
  "other",
] as const;
