/**
 * The report at the end of an import (spec 46 §17): counts, failures grouped
 * by code with the rows' keys, warnings, the password users exported without
 * a hash, and what to do next. Built from the batch answers, which never
 * carry a credential; the report adds none.
 */
import type { Summary } from "./format";
import type { LocalMemberFailure } from "./prepare";
import type { BatchAnswer, ImportOrganization } from "./types";

export interface Counts {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

export interface CodeGroup {
  code: string;
  kind: "user" | "organization" | "member" | "root_member";
  count: number;
  keys: string[];
}

export interface ReportData {
  dry_run: boolean;
  run_id: string;
  users: Counts;
  organizations: Counts & {
    /**
     * Dry run only: organizations that failed only because their members are
     * users this same import creates. A dry run creates no users, so the API
     * cannot find them yet; they resolve when the import is applied.
     */
    pending_users: number;
  };
  /**
   * Imported users the server made root members with their `root_roles`, from
   * each record's `root_member`. `skipped`: the user was a root member already
   * and the run does not update, or does with the same roles. `failed` also
   * counts users sent without root roles because `--role-map` does not name
   * one (`role_not_mapped`). A dry run counts what the server would do.
   */
  root_members: Counts;
  /** Batches sent by this command. */
  batches: number;
  failures: CodeGroup[];
  warnings: CodeGroup[];
  /** From the export: users with a password the source did not export. They reset it by email. */
  password_users_without_hash: number | null;
  /** External identities not sent because the run maps no connection of their type, per type. */
  identities_not_imported: Record<string, number>;
  /** Users whose TOTP secret was not sent because the run names no app to store it under. */
  totp_not_imported: number;
  next_steps: string[];
}

/** Keys kept per code in the report; `records` lists the rest. */
const KEYS_PER_CODE = 100;

const zero = (): Counts => ({ created: 0, updated: 0, skipped: 0, failed: 0 });

export class ReportBuilder {
  private readonly users = zero();
  private readonly organizations = { ...zero(), pending_users: 0 };
  private readonly rootMembers = zero();
  private readonly failures = new Map<string, CodeGroup>();
  private readonly warnings = new Map<string, CodeGroup>();
  private batches = 0;
  /** Dry run: the keys of users the import would create or match, to recognize organizations waiting on them. */
  private readonly importedUsers = new Set<string>();
  summary: Summary | undefined;
  readonly identitiesNotImported = new Map<string, number>();
  /** Users whose TOTP secret was not sent because the run names no TOTP app. */
  totpNotImported = 0;

  constructor(
    readonly dryRun: boolean,
    readonly runId: string,
  ) {}

  /**
   * Records a user batch's answer. `sent` is the batch as sent, for the rows'
   * keys and root roles. A warning on a row's `root_roles` is the root
   * member's, not the user's: a failed root member's goes into the failures,
   * once, as kind `root_member`.
   */
  addUsers(answer: BatchAnswer, sent: { legacy_subject?: string; external_id?: string; email?: string; root_roles?: string[] }[]): void {
    this.batches++;
    for (const record of answer.records) {
      const row = sent[record.index];
      const key = userKey(record, row);
      this.users[record.outcome]++;
      if (record.outcome !== "failed" && row) {
        for (const k of [row.legacy_subject, row.external_id]) if (k) this.importedUsers.add(k);
      }
      for (const error of record.errors ?? []) add(this.failures, error.code, "user", key);

      const rootFailed = record.root_member?.outcome === "failed";
      if (record.root_member) this.rootMembers[record.root_member.outcome]++;
      let rootFailureReported = false;
      for (const warning of record.warnings ?? []) {
        const at = rootRolesField(warning.field);
        if (at === undefined) {
          add(this.warnings, warning.code, "user", key);
          continue;
        }
        const role = at.role === undefined ? undefined : row?.root_roles?.[at.role];
        const shown = role === undefined ? key : `${key} (${role})`;
        if (rootFailed) {
          add(this.failures, warning.code, "root_member", shown);
          rootFailureReported = true;
        } else {
          add(this.warnings, warning.code, "root_member", shown);
        }
      }
      // A failed root member with no warning saying why still shows in the failures.
      if (rootFailed && !rootFailureReported) add(this.failures, "root_member_failed", "root_member", key);
    }
  }

  addOrganizations(answer: BatchAnswer, sent: ImportOrganization[]): void {
    this.batches++;
    for (const record of answer.records) {
      const row = sent[record.index];
      const key = record.key ?? row?.external_id ?? `#${record.index}`;

      if (this.dryRun && record.outcome === "failed" && row && this.waitsOnImportedUsers(record.errors ?? [], row)) {
        this.organizations.pending_users++;
        continue;
      }

      this.organizations[record.outcome]++;
      for (const error of record.errors ?? []) add(this.failures, error.code, "organization", key);
      for (const warning of record.warnings ?? []) add(this.warnings, warning.code, "organization", key);
    }
  }

  addLocalFailures(failures: LocalMemberFailure[]): void {
    for (const f of failures) add(this.failures, f.code, "member", `${f.organization}/${f.member} (${f.role})`);
  }

  /** A user sent without root roles by the CLI itself: `role` names the role at fault, when one is. */
  addRootFailure(code: string, key: string, role?: string): void {
    this.rootMembers.failed++;
    add(this.failures, code, "root_member", role === undefined ? key : `${key} (${role})`);
  }

  private waitsOnImportedUsers(errors: { code: string; field?: string }[], row: ImportOrganization): boolean {
    if (errors.length === 0) return false;
    if (!errors.every((e) => e.code === "user_not_found" || e.code === "owners_required")) return false;
    return row.members.every((m) => {
      const ref = m.legacy_subject ?? m.user_external_id;
      return ref !== undefined && this.importedUsers.has(ref);
    });
  }

  build(): ReportData {
    const failures = [...this.failures.values()].sort((a, b) => b.count - a.count);
    const warnings = [...this.warnings.values()].sort((a, b) => b.count - a.count);
    const data: ReportData = {
      dry_run: this.dryRun,
      run_id: this.runId,
      users: { ...this.users },
      organizations: { ...this.organizations },
      root_members: { ...this.rootMembers },
      batches: this.batches,
      failures,
      warnings,
      password_users_without_hash: this.summary?.password_users_without_hash ?? null,
      identities_not_imported: Object.fromEntries(this.identitiesNotImported),
      totp_not_imported: this.totpNotImported,
      next_steps: [],
    };
    data.next_steps = nextSteps(data);
    return data;
  }
}

/** A user row's key in the report: the record's, else the row's own references. */
export function userKey(record: { index: number; key?: string }, row: { legacy_subject?: string; external_id?: string; email?: string } | undefined): string {
  return record.key ?? row?.legacy_subject ?? row?.external_id ?? row?.email ?? `#${record.index}`;
}

/** `users[i].root_roles` or `users[i].root_roles[j]`: the warning is the root member's, and `role` is j. */
function rootRolesField(field: string | undefined): { role?: number } | undefined {
  const match = field === undefined ? null : /^users\[\d+\]\.root_roles(?:\[(\d+)\])?$/.exec(field);
  if (!match) return undefined;
  return match[1] === undefined ? {} : { role: Number(match[1]) };
}

function add(groups: Map<string, CodeGroup>, code: string, kind: CodeGroup["kind"], key: string): void {
  const id = `${kind}:${code}`;
  let group = groups.get(id);
  if (!group) {
    group = { code, kind, count: 0, keys: [] };
    groups.set(id, group);
  }
  group.count++;
  if (group.keys.length < KEYS_PER_CODE) group.keys.push(key);
}

function has(data: ReportData, code: string, kind?: CodeGroup["kind"]): boolean {
  return data.failures.some((f) => f.code === code && (kind === undefined || f.kind === kind));
}

export function nextSteps(data: ReportData): string[] {
  const steps: string[] = [];
  const run = data.run_id;

  if (has(data, "identifier_conflict")) {
    steps.push(
      "identifier_conflict: another Pontive user already has these rows' email, phone or username. Email never matches an import to an existing user; resolve each one (merge, delete or change the row) and import again.",
    );
  }
  if (has(data, "migration_source_required")) {
    steps.push("migration_source_required: create a source (pontive migrate source create --name … --type …) and import into a run with --source msrc_….");
  }
  if (has(data, "owners_required")) {
    steps.push("owners_required: a new organization needs a member with the owner role. Map one with --role-map <source_role>=owner.");
  }
  if (has(data, "role_not_mapped", "member")) {
    steps.push("role_not_mapped (member): these members hold a role --role-map does not name, so they were left out of the organization; add it to the map and import again.");
  }
  if (has(data, "role_not_mapped", "root_member")) {
    steps.push(
      "role_not_mapped (root_member): these users hold a root role --role-map does not name, so they were imported without any root role; add it to the map and import again.",
    );
  }
  if (has(data, "role_not_found")) {
    steps.push(
      "role_not_found: these roles do not exist in this instance, as org roles for an organization's members or root roles for root_roles; map them with --role-map or create them first.",
    );
  }
  if (has(data, "role_not_assignable", "root_member") || has(data, "role_instance_mismatch", "root_member")) {
    steps.push(
      "role_not_assignable / role_instance_mismatch (root_member): these roles are inherited-only, or bound to another resource, and cannot be granted on the root; map them to an assignable root role with --role-map.",
    );
  }
  if (has(data, "user_not_active", "root_member")) {
    steps.push("user_not_active (root_member): these users are, or are imported, deactivated, and a deactivated user is given no root roles; grant them once reactivated.");
  }
  if (has(data, "invalid", "root_member")) {
    steps.push("invalid (root_member): these rows' root_roles hold an empty role or more than 20; fix them in the file and import again.");
  }
  if (has(data, "internal_error", "root_member") || has(data, "root_member_failed", "root_member")) {
    steps.push(
      "internal_error (root_member): these users were imported but not made root members; import the file again into a new run (delete .pontive-import-state.json first): the users come back skipped and are made root members.",
    );
  }
  if (has(data, "password_hash_invalid") || has(data, "hasher_unsupported")) {
    steps.push("password_hash_invalid / hasher_unsupported: these users are not imported with their password; fix or remove password_hash in their rows to import them, and they reset by email.");
  }

  const identityTypes = Object.keys(data.identities_not_imported);
  if (identityTypes.length > 0) {
    steps.push(
      `External identities not imported for ${identityTypes.join(", ")}: the run maps no connection of that type. Those users re-link by email at their first sign-in; to import them, pass --identity-connection <type>=app_…:<connection_slug> on a new run.`,
    );
  }
  if (data.totp_not_imported > 0) {
    steps.push(
      `${data.totp_not_imported} users' TOTP secrets were not imported: the run names no app to store them under. They enroll again; to import them, pass --totp-app app_… on a new run.`,
    );
  }
  if (data.failures.some((f) => f.code === "owner_requires_transfer" && f.kind !== "root_member")) {
    steps.push("owner_requires_transfer: owners are set only when the import creates the organization; grant owner on an existing one by transferring ownership.");
  }
  if (has(data, "owner_requires_transfer", "root_member")) {
    steps.push(
      "owner_requires_transfer (root_member): import never grants the root's owner role, nor replaces the roles of a root member who holds owner, so these users got no root roles; map their roles to roles other than owner, and give owner by transferring the root's ownership.",
    );
  }
  if (data.password_users_without_hash) {
    steps.push(`${data.password_users_without_hash} password users were exported without a hash: they set a new password by email at their first Pontive sign-in.`);
  }

  if (data.dry_run) {
    if (data.organizations.pending_users > 0) {
      steps.push(
        `${data.organizations.pending_users} organizations wait on users this import creates; a dry run creates none, so they show as pending and resolve when applied.`,
      );
    }
    steps.push("Nothing was written. Re-run with --apply to import.");
  } else {
    const failed = data.users.failed + data.organizations.failed;
    if (failed > 0) steps.push(`List every failed row: pontive migrate records ${run} --outcome failed`);
    steps.push(`Check the run: pontive migrate status ${run}`);
    steps.push(`Undo it: pontive migrate revert ${run} (a dry run), then with --apply`);
  }

  return steps;
}

/** The report for people. */
export function renderReport(data: ReportData): string[] {
  const lines: string[] = [];
  const title = data.dry_run ? `Dry run of ${data.run_id}: nothing was written.` : `Imported into ${data.run_id}.`;
  lines.push(title, "");

  const counts = (c: Counts) => `${c.created} created, ${c.updated} updated, ${c.skipped} skipped, ${c.failed} failed`;
  const verb = data.dry_run ? "would be" : "";
  lines.push(`Users${verb ? ` (${verb})` : ""}:         ${counts(data.users)}`);
  const pending = data.dry_run && data.organizations.pending_users > 0 ? `, ${data.organizations.pending_users} pending users` : "";
  lines.push(`Organizations${verb ? ` (${verb})` : ""}: ${counts(data.organizations)}${pending}`);
  const root = data.root_members;
  if (root.created + root.updated + root.skipped + root.failed > 0) {
    lines.push(`Root members${verb ? ` (${verb})` : ""}:  ${root.created} added, ${root.updated} updated, ${root.skipped} skipped, ${root.failed} failed`);
  }

  if (data.failures.length > 0) {
    lines.push("", "Failures:");
    for (const f of data.failures) {
      const shown = f.keys.slice(0, 10);
      const more = f.count > shown.length ? `, … ${f.count - shown.length} more` : "";
      lines.push(`  ${f.code} (${f.kind}, ${f.count}): ${shown.join(", ")}${more}`);
    }
  }
  if (data.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of data.warnings) lines.push(`  ${w.code} (${w.kind}, ${w.count}): ${w.keys.slice(0, 5).join(", ")}${w.count > 5 ? ", …" : ""}`);
  }
  if (data.password_users_without_hash !== null) {
    lines.push("", `Password users without a hash: ${data.password_users_without_hash}`);
  }
  if (data.next_steps.length > 0) {
    lines.push("", "Next:");
    for (const step of data.next_steps) lines.push(`  - ${step}`);
  }

  return lines;
}
