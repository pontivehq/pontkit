/**
 * Amazon Cognito user pools, through @aws-sdk/client-cognito-identity-provider
 * (loaded only when this exporter runs), with AWS credentials from the SDK's
 * default chain (AWS_ACCESS_KEY_ID…, AWS_PROFILE, SSO, …). `--user-pool-id`
 * names the pool; the region is AWS_REGION, else the pool id's prefix.
 *
 * Verified against AWS's docs, 2026-12-02:
 * - ListUsers: Limit ≤ 60, PaginationToken; a page can be short while more
 *   remain, so it loops until no token. Users[{ Username, Attributes[{ Name,
 *   Value }], UserCreateDate, Enabled, UserStatus }]. UserList quota 30 RPS.
 *   AttributesToGet is not sent: it errors when a user lacks one.
 *   https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_ListUsers.html
 *   https://docs.aws.amazon.com/cognito/latest/developerguide/quotas.html
 * - Groups: ListGroups then ListUsersInGroup per group, far fewer calls than
 *   AdminListGroupsForUser per user. Cognito's own groups for federated users
 *   ("{pool id}_{provider}") are skipped. A group is pool-wide, with no
 *   tenant of its own, so a user's groups become their root roles
 *   (`root_roles`, mapped by `import --role-map`), and are kept as
 *   metadata.cognito_groups for the app.
 *   https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_ListGroups.html
 * - Attributes are strings, email_verified and phone_number_verified "true".
 *   https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html
 * - `identities`: a JSON string, [{ userId, providerName, providerType
 *   (Google, SignInWithApple, OIDC, SAML, Facebook, LoginWithAmazon), issuer,
 *   primary, dateCreated }]. userId is the provider's subject for a federated
 *   sign-in, but an identity linked by AdminLinkProviderForUser on another
 *   attribute carries that attribute (an email): those are not exported.
 *   https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-identity-federation-consolidate-users.html
 * - No API returns password hashes or TOTP secrets: password users reset by
 *   email at their first Pontive sign-in, TOTP users enroll again.
 *   https://docs.aws.amazon.com/cognito/latest/developerguide/managing-users-passwords.html
 */
import type { ConnectionType, ImportUser } from "../types";
import { compact, type Exporter, ExportStats, externalIdMode, flagString, identity, isoDate, pick, requireEmail } from "./common";
import { CliError } from "../../errors";

const PROVIDERS: Record<string, ConnectionType> = {
  Google: "google",
  SignInWithApple: "apple",
  OIDC: "oidc",
};

export interface CognitoUser {
  Username?: string;
  Attributes?: { Name?: string; Value?: string }[];
  UserCreateDate?: Date | number | string;
  Enabled?: boolean;
  UserStatus?: string;
}

export function mapCognitoUser(user: CognitoUser, groups: string[], stats: ExportStats, externalId: "legacy" | "none"): ImportUser | undefined {
  const attrs = new Map((user.Attributes ?? []).map((a) => [a.Name ?? "", a.Value ?? ""]));
  const sub = attrs.get("sub") ?? user.Username ?? "";
  const email = attrs.get("email") || undefined;

  let identities: { userId?: string; providerType?: string; providerName?: string }[] = [];
  const raw = attrs.get("identities");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) identities = parsed as typeof identities;
    } catch {
      // Not JSON: no identities.
    }
  }
  const external = identities
    .filter((i) => !(email && i.userId?.toLowerCase() === email.toLowerCase()))
    .map((i) => identity(stats, i.providerName ?? i.providerType ?? "unknown", PROVIDERS[i.providerType ?? ""], i.userId))
    .filter((i) => i !== undefined);

  if (user.UserStatus !== "EXTERNAL_PROVIDER") stats.passwordUsersWithoutHash++;

  const custom: Record<string, unknown> = {};
  for (const [name, value] of attrs) if (name.startsWith("custom:")) custom[name.slice("custom:".length)] = value;

  const phone = attrs.get("phone_number") || undefined;
  const row: ImportUser = compact({
    legacy_subject: sub,
    external_id: externalId === "legacy" ? sub : undefined,
    email,
    email_verified: email ? attrs.get("email_verified") === "true" : undefined,
    phone,
    phone_verified: phone ? attrs.get("phone_number_verified") === "true" : undefined,
    username: attrs.get("preferred_username") || undefined,
    name: attrs.get("name") || undefined,
    given_name: attrs.get("given_name") || undefined,
    family_name: attrs.get("family_name") || undefined,
    picture: attrs.get("picture") || undefined,
    locale: attrs.get("locale") || undefined,
    metadata: groups.length > 0 ? { cognito_groups: groups } : undefined,
    root_roles: groups,
    private_metadata: custom,
    status: user.Enabled === false ? "deactivated" : undefined,
    created_at: isoDate(user.UserCreateDate),
    external_identities: external,
  });

  return requireEmail(stats, row, sub) ? row : undefined;
}

type Send = (command: unknown) => Promise<Record<string, unknown>>;
type CommandClass = new (input: Record<string, unknown>) => unknown;

export const cognito: Exporter = {
  provider: "cognito",
  sourceType: "cognito",
  summary: "Cognito ListUsers and groups (--user-pool-id, AWS credentials from the environment); needs @aws-sdk/client-cognito-identity-provider",

  async run(ctx, emit, stats) {
    const pool = flagString(ctx.flags, "user-pool-id");
    if (!pool) throw new CliError("invalid_arguments", "The cognito exporter needs --user-pool-id (as us-east-1_AbC123).");
    const region = ctx.env.AWS_REGION?.trim() || ctx.env.AWS_DEFAULT_REGION?.trim() || pool.split("_")[0];
    const mode = externalIdMode(ctx.flags);

    const sdk = await ctx.load("@aws-sdk/client-cognito-identity-provider", "@aws-sdk/client-cognito-identity-provider");
    const Client = pick<new (config: Record<string, unknown>) => { send: Send }>(sdk, "CognitoIdentityProviderClient");
    const ListUsers = pick<CommandClass>(sdk, "ListUsersCommand");
    const ListGroups = pick<CommandClass>(sdk, "ListGroupsCommand");
    const ListUsersInGroup = pick<CommandClass>(sdk, "ListUsersInGroupCommand");
    const client = new Client({ region });
    const send: Send = (command) => client.send(command);

    const groupsByUser = new Map<string, string[]>();
    let groupToken: string | undefined;
    do {
      const page = await send(new ListGroups({ UserPoolId: pool, Limit: 60, NextToken: groupToken }));
      for (const group of (page.Groups as { GroupName?: string }[] | undefined) ?? []) {
        const name = group.GroupName;
        if (!name || name.startsWith(`${pool}_`)) continue;
        let memberToken: string | undefined;
        do {
          const members = await send(new ListUsersInGroup({ UserPoolId: pool, GroupName: name, Limit: 60, NextToken: memberToken }));
          for (const u of (members.Users as CognitoUser[] | undefined) ?? []) {
            if (u.Username) groupsByUser.set(u.Username, [...(groupsByUser.get(u.Username) ?? []), name]);
          }
          memberToken = members.NextToken as string | undefined;
        } while (memberToken);
      }
      groupToken = page.NextToken as string | undefined;
    } while (groupToken);

    let token: string | undefined;
    do {
      const page = await send(new ListUsers({ UserPoolId: pool, Limit: 60, PaginationToken: token }));
      for (const user of (page.Users as CognitoUser[] | undefined) ?? []) {
        const row = mapCognitoUser(user, groupsByUser.get(user.Username ?? "") ?? [], stats, mode);
        if (!row) continue;
        stats.users++;
        await emit({ kind: "user", user: row });
      }
      token = page.PaginationToken as string | undefined;
      if (stats.users % 1200 < 60) ctx.info(`Cognito: ${stats.users} users read.`);
    } while (token);

    stats.notes.push(
      "Cognito exports no password hashes and no TOTP secrets: password users set a new password by email at their first Pontive sign-in, and TOTP users enroll again.",
    );
    stats.notes.push(
      "Cognito groups are exported as each user's root roles, which import maps through --role-map, and as metadata.cognito_groups; not as organizations.",
    );
  },
};
