/**
 * What `import` does to each row before sending it: organization and root
 * roles through `--role-map`, and external identities kept only for the
 * connection types the run maps (`--identity-connection`).
 */
import { CliError } from "../errors";
import type { IdentityConnection, ImportMember, ImportOrganization, ImportUser } from "./types";

/** `--role-map a=b,c=d`, repeatable. Without one, roles pass through unchanged. */
export function parseRoleMap(values: string[]): Map<string, string> | undefined {
  if (values.length === 0) return undefined;

  const map = new Map<string, string>();
  for (const value of values) {
    for (const pair of value.split(",")) {
      const trimmed = pair.trim();
      if (trimmed === "") continue;
      const at = trimmed.lastIndexOf("=");
      if (at <= 0 || at === trimmed.length - 1) {
        throw new CliError("invalid_arguments", `--role-map takes source_role=pontive_role pairs; got "${trimmed}".`);
      }
      map.set(trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim());
    }
  }

  return map;
}

/** `--identity-connection google=app_…:slug`, repeatable. */
export function parseIdentityConnections(values: string[]): IdentityConnection[] {
  return values.map((value) => {
    const match = /^([a-z_]+)=(app_[^:\s]+):([^:\s]+)$/.exec(value.trim());
    if (!match) {
      throw new CliError(
        "invalid_arguments",
        `--identity-connection takes connection_type=app_id:connection_slug, as google=app_01J…:google; got "${value}".`,
      );
    }
    return { connection_type: match[1], app_id: match[2], connection_slug: match[3] };
  });
}

/** A member the CLI took out of its organization before sending it. */
export interface LocalMemberFailure {
  organization: string;
  member: string;
  code: "role_not_mapped";
  role: string;
}

export function memberReference(member: ImportMember): string {
  return member.legacy_subject ?? member.user_external_id ?? member.user_id ?? "(no reference)";
}

/**
 * Maps an organization's member roles. A member holding a role the map does
 * not name is left out and reported: a member is imported with the roles the
 * customer chose, or not at all.
 */
export function mapRoles(organization: ImportOrganization, map: Map<string, string> | undefined): { organization: ImportOrganization; failures: LocalMemberFailure[] } {
  if (!map) return { organization, failures: [] };

  const failures: LocalMemberFailure[] = [];
  const members: ImportMember[] = [];
  for (const member of organization.members) {
    const unmapped = member.roles.find((role) => !map.has(role));
    if (unmapped !== undefined) {
      failures.push({ organization: organization.external_id, member: memberReference(member), code: "role_not_mapped", role: unmapped });
      continue;
    }
    members.push({ ...member, roles: [...new Set(member.roles.map((role) => map.get(role)!))] });
  }

  return { organization: { ...organization, members }, failures };
}

/**
 * Maps a user's root roles as `mapRoles` maps a member's: with a map, a role
 * it does not name leaves the user out of the root, reported; without one,
 * the roles pass through. Either way they are deduplicated.
 */
export function mapRootRoles(roles: string[], map: Map<string, string> | undefined): { roles: string[] } | { unmapped: string } {
  if (!map) return { roles: [...new Set(roles)] };
  const unmapped = roles.find((role) => !map.has(role));
  if (unmapped !== undefined) return { unmapped };
  return { roles: [...new Set(roles.map((role) => map.get(role)!))] };
}

/**
 * A user row as sent: its `root_roles` mapped through `--role-map`, for the
 * server to grant in the batch. A row holding a root role the map does not
 * name is sent without any, the user still imported, and `unmapped` names the
 * role. A row with no root roles is sent without the field.
 */
export function withMappedRootRoles(user: ImportUser, map: Map<string, string> | undefined): { user: ImportUser; unmapped?: string } {
  if (user.root_roles === undefined) return { user };
  const { root_roles: roles, ...rest } = user;
  if (roles.length === 0) return { user: rest };
  const mapped = mapRootRoles(roles, map);
  if ("unmapped" in mapped) return { user: rest, unmapped: mapped.unmapped };
  return { user: { ...rest, root_roles: mapped.roles } };
}

/**
 * Keeps a user's external identities whose connection type the run maps. The
 * others are left out, counted per type, so a user is never failed for an
 * identity they can re-link by email at their first sign-in (spec 46 §8.1).
 */
export function filterIdentities(user: ImportUser, mapped: ReadonlySet<string>, skipped: Map<string, number>): ImportUser {
  if (!user.external_identities?.length) return user;

  const kept = user.external_identities.filter((identity) => {
    if (mapped.has(identity.connection_type)) return true;
    skipped.set(identity.connection_type, (skipped.get(identity.connection_type) ?? 0) + 1);
    return false;
  });

  if (kept.length === user.external_identities.length) return user;
  const { external_identities: _dropped, ...rest } = user;
  return kept.length > 0 ? { ...rest, external_identities: kept } : rest;
}

/**
 * Leaves out a user's TOTP secret when the run names no app to store it under
 * (`--totp-app`): the API would fail the whole row `totp_apps_required`. The
 * user is imported and enrolls TOTP again; the report counts them.
 */
export function filterTotp(user: ImportUser, hasTotpApps: boolean, counter: { totpNotImported: number }): ImportUser {
  if (!user.totp || hasTotpApps) return user;
  counter.totpNotImported++;
  const { totp: _dropped, ...rest } = user;
  return rest;
}
