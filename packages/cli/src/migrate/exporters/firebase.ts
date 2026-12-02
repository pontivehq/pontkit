/**
 * Firebase Authentication, through the Admin SDK (`firebase-admin`, loaded
 * only when this exporter runs) with a service account from
 * GOOGLE_APPLICATION_CREDENTIALS (or application default credentials, with
 * GOOGLE_CLOUD_PROJECT).
 *
 * Verified against Firebase's docs, 2026-12-02:
 * - listUsers(maxResults ≤ 1000, pageToken) → { users, pageToken }, ordered
 *   by uid. https://firebase.google.com/docs/auth/admin/manage-users
 * - UserRecord: uid, email, emailVerified, phoneNumber, displayName, photoURL,
 *   disabled, metadata.creationTime (a UTC date string), customClaims,
 *   providerData[{ providerId, uid, email }], passwordHash, passwordSalt,
 *   multiFactor.enrolledFactors[{ factorId: "phone" | "totp" }], tenantId.
 *   https://firebase.google.com/docs/reference/admin/node/firebase-admin.auth.userrecord
 * - passwordHash and passwordSalt are URL-safe base64 from listUsers, and are
 *   set only when the caller holds firebaseauth.configs.getHashConfig (a
 *   custom role; not the SDK service account's default); they are empty for
 *   a user whose hash is not Firebase's scrypt. They are sent as standard
 *   base64. Some SDK versions answer the placeholder "REDACTED" without the
 *   permission (undocumented); it is treated as no hash.
 * - The project's hash parameters (signer key, salt separator, rounds, memory
 *   cost) are in the console (Authentication, Users, ⋮, Password hash
 *   parameters) or Identity Toolkit's projects.getConfig signIn.hashConfig;
 *   not in the Admin SDK. They go on the migration source
 *   (`pontive migrate source create --type firebase --hash-config …`), never
 *   in the export file. https://firebase.google.com/docs/auth/admin/import-users
 * - MFA: phone and TOTP factors exist (spec 46 §1.1 says SMS only; TOTP was
 *   added with Identity Platform). Neither exports a secret: those users
 *   enroll again. https://firebase.google.com/docs/reference/admin/node/firebase-admin.auth.multifactorsettings
 * - Users without an email (phone-only) are left out and listed: Pontive
 *   requires an email.
 */
import type { ConnectionType, ImportUser, PasswordHash } from "../types";
import { compact, type Exporter, ExportStats, externalIdMode, identity, isoDate, pick, requireEmail } from "./common";
import { CliError } from "../../errors";

const PROVIDERS: Record<string, ConnectionType | "not_portable"> = {
  "google.com": "google",
  "github.com": "github",
  "apple.com": "apple",
  "microsoft.com": "not_portable",
};

/** The account's own sign-in methods, not a social identity. */
const OWN = new Set(["password", "phone", "emailLink"]);

const REDACTED = new Set(["REDACTED", "UkVEQUNURUQ=", "UkVEQUNURUQ"]);

export interface FirebaseUserRecord {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  phoneNumber?: string;
  displayName?: string;
  photoURL?: string;
  disabled?: boolean;
  metadata?: { creationTime?: string };
  customClaims?: Record<string, unknown>;
  providerData?: { providerId: string; uid: string; email?: string }[];
  passwordHash?: string;
  passwordSalt?: string;
  multiFactor?: { enrolledFactors?: { factorId: string }[] };
}

/** URL-safe base64 to standard, padded. */
export function standardBase64(value: string): string {
  const s = value.replace(/-/g, "+").replace(/_/g, "/");
  return s + "=".repeat((4 - (s.length % 4)) % 4);
}

export function mapFirebaseUser(user: FirebaseUserRecord, stats: ExportStats, externalId: "legacy" | "none"): ImportUser | undefined {
  const providers = user.providerData ?? [];
  const isPasswordUser = providers.some((p) => p.providerId === "password");

  let passwordHash: PasswordHash | undefined;
  if (user.passwordHash && !REDACTED.has(user.passwordHash) && user.passwordSalt) {
    passwordHash = { hasher: "firebase_scrypt", value: standardBase64(user.passwordHash), salt: standardBase64(user.passwordSalt) };
  } else if (isPasswordUser) {
    stats.passwordUsersWithoutHash++;
  }

  if (user.multiFactor?.enrolledFactors?.some((f) => f.factorId === "totp")) stats.totpNotExported++;

  const external = providers
    .filter((p) => !OWN.has(p.providerId))
    .map((p) => identity(stats, p.providerId, p.providerId.startsWith("oidc.") ? "oidc" : PROVIDERS[p.providerId], p.uid, p.email))
    .filter((i) => i !== undefined);

  const row: ImportUser = compact({
    legacy_subject: user.uid,
    external_id: externalId === "legacy" ? user.uid : undefined,
    email: user.email,
    email_verified: user.email ? Boolean(user.emailVerified) : undefined,
    phone: user.phoneNumber,
    // Firebase holds a phone number only once it signed in with it.
    phone_verified: user.phoneNumber ? true : undefined,
    name: user.displayName,
    picture: user.photoURL,
    private_metadata: user.customClaims,
    status: user.disabled ? "deactivated" : undefined,
    created_at: isoDate(user.metadata?.creationTime),
    password_hash: passwordHash,
    external_identities: external,
  });

  return requireEmail(stats, row, user.uid) ? row : undefined;
}

interface FirebaseAuth {
  listUsers(maxResults?: number, pageToken?: string): Promise<{ users: FirebaseUserRecord[]; pageToken?: string }>;
}

export const firebase: Exporter = {
  provider: "firebase",
  sourceType: "firebase",
  summary: "Firebase Admin SDK listUsers (GOOGLE_APPLICATION_CREDENTIALS); needs the firebase-admin package; hash parameters go on the source",

  async run(ctx, emit, stats) {
    if (!ctx.env.GOOGLE_APPLICATION_CREDENTIALS && !ctx.env.GOOGLE_CLOUD_PROJECT) {
      throw new CliError(
        "provider_credentials_required",
        "The firebase exporter uses a service account: set GOOGLE_APPLICATION_CREDENTIALS to its JSON key file (or GOOGLE_CLOUD_PROJECT with application default credentials).",
      );
    }
    const mode = externalIdMode(ctx.flags);

    const app = await ctx.load("firebase-admin/app", "firebase-admin");
    const authModule = await ctx.load("firebase-admin/auth", "firebase-admin");
    const initializeApp = pick<(options: Record<string, unknown>, name?: string) => unknown>(app, "initializeApp");
    const applicationDefault = pick<() => unknown>(app, "applicationDefault");
    const getAuth = pick<(app?: unknown) => FirebaseAuth>(authModule, "getAuth");

    const instance = initializeApp(
      { credential: applicationDefault(), ...(ctx.env.GOOGLE_CLOUD_PROJECT ? { projectId: ctx.env.GOOGLE_CLOUD_PROJECT } : {}) },
      "pontive-migrate",
    );
    const auth = getAuth(instance);

    let token: string | undefined;
    let withHash = 0;
    do {
      const page = await auth.listUsers(1000, token);
      for (const user of page.users) {
        const row = mapFirebaseUser(user, stats, mode);
        if (!row) continue;
        if (row.password_hash) withHash++;
        stats.users++;
        await emit({ kind: "user", user: row });
      }
      token = page.pageToken;
      ctx.info(`Firebase: ${stats.users} users read.`);
    } while (token);

    if (withHash === 0 && stats.passwordUsersWithoutHash > 0) {
      stats.notes.push(
        "No password hashes came back: the service account needs firebaseauth.configs.getHashConfig (a custom IAM role) for listUsers to answer them.",
      );
    }
    if (withHash > 0) {
      stats.notes.push("Firebase hashes need the project's hash parameters on the migration source: pontive migrate source create --type firebase --hash-config <file>.");
    }
    stats.notes.push("Firebase has no organizations; Identity Platform tenants are not exported.");
  },
};
