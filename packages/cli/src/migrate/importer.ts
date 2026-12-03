/**
 * The import pipeline (spec 46 §5, §17): a run, then users in batches, each
 * batch's users given their root roles, then organizations in batches, one
 * batch at a time. Always a full dry run first;
 * with `apply`, a confirmation, then the same batches again for real, resuming
 * from the state file when there is one.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { cancelled, CliError } from "../errors";
import type { PontiveApi } from "./api";
import { organizationBatches, userBatches } from "./batch";
import { readLines, type Summary } from "./format";
import { filterIdentities, filterTotp, mapRoles, mapRootRoles, withoutRootRoles, type LocalMemberFailure } from "./prepare";
import { ReportBuilder, renderReport, type ReportData } from "./report";
import { loadState, saveState, type ImportState } from "./state";
import type { BatchAnswer, ImportOrganization, ImportUser, RunOptions, UserImport } from "./types";

/** Where the rows come from: a file, read twice per pass, or an export held in memory. */
export interface RowSource {
  users(): AsyncIterable<ImportUser>;
  organizations(): AsyncIterable<ImportOrganization>;
  /** The export's summary, once `users()` has been read. */
  summary(): Summary | undefined;
}

export function fileSource(path: string): RowSource {
  let summary: Summary | undefined;
  return {
    async *users() {
      for await (const line of readLines(path)) {
        if (line.kind === "user") yield line.user;
        else if (line.kind === "summary") summary = line.summary;
      }
    },
    async *organizations() {
      for await (const line of readLines(path)) if (line.kind === "organization") yield line.organization;
    },
    summary: () => summary,
  };
}

export function memorySource(users: ImportUser[], organizations: ImportOrganization[], summary?: Summary): RowSource {
  return {
    async *users() {
      yield* users;
    },
    async *organizations() {
      yield* organizations;
    },
    summary: () => summary,
  };
}

export interface ImportIo {
  info(message: string): void;
  warn(message: string): void;
  /** Asks to apply; resolves false when declined. */
  confirm(question: string): Promise<boolean>;
  now(): Date;
}

export interface ImportSettings {
  /** An existing run (`--run`). */
  runId?: string;
  /** `--source`. */
  sourceId?: string;
  /** The new run's name. */
  name: string;
  options: RunOptions;
  /** Whether options were given as flags, to warn that an existing run ignores them. */
  optionsFromFlags: boolean;
  roleMap?: Map<string, string>;
  apply: boolean;
  /** The imported file and its SHA-256, for the state file. Absent for `run`, which keeps no state. */
  file?: { path: string; sha256: string };
}

export interface ImportResult {
  run: UserImport;
  dry_run: ReportData;
  applied?: ReportData;
  /** The run's own counters after the apply, across every resumed attempt. */
  run_counts?: Record<string, number>;
}

function runFingerprint(settings: ImportSettings): string {
  return createHash("sha256")
    .update(JSON.stringify({ source: settings.sourceId ?? null, options: settings.options }))
    .digest("hex")
    .slice(0, 16);
}

async function resolveRun(api: PontiveApi, settings: ImportSettings, io: ImportIo): Promise<{ run: UserImport; state?: ImportState }> {
  const fp = runFingerprint(settings);
  let state: ImportState | undefined;
  if (settings.file) {
    try {
      state = await loadState(settings.file.path, settings.file.sha256);
    } catch (error) {
      // With --run the caller names the run; a state for another version of the file is not used.
      if (!(settings.runId && error instanceof CliError && error.code === "state_mismatch")) throw error;
    }
  }

  if (settings.runId) {
    const run = await api.getRun(settings.runId);
    if (settings.optionsFromFlags) io.warn(`Importing into existing run ${run.id}: its own options apply, not the option flags.`);
    if (state && state.run_id !== run.id) state = undefined;
    return { run: assertOpen(run), state };
  }

  if (state) {
    const applied = state.users_batches_applied + state.organizations_batches_applied;
    if (state.run_fingerprint === fp || applied > 0) {
      if (state.run_fingerprint !== fp) {
        throw new CliError(
          "run_options_fixed",
          `${basename(settings.file!.path)} is part way into run ${state.run_id}, whose source and options differ from these flags. Re-run with the flags it was started with, or delete ${".pontive-import-state.json"} to start a new run.`,
          undefined,
          { run_id: state.run_id },
        );
      }
      try {
        const run = await api.getRun(state.run_id);
        io.info(`Continuing run ${run.id} from ${".pontive-import-state.json"}.`);
        return { run: assertOpen(run), state };
      } catch (error) {
        if (!(error instanceof CliError && error.code === "user_import_not_found") || applied > 0) throw error;
      }
    }
  }

  const run = await api.createRun({
    name: settings.name,
    ...(settings.sourceId ? { migration_source_id: settings.sourceId } : {}),
    options: settings.options,
  });
  io.info(`Created run ${run.id}.`);

  if (settings.file) {
    state = {
      version: 1,
      file: basename(settings.file.path),
      sha256: settings.file.sha256,
      run_id: run.id,
      run_fingerprint: fp,
      phase: "users",
      users_batches_applied: 0,
      organizations_batches_applied: 0,
      updated_at: io.now().toISOString(),
    };
    await saveState(settings.file.path, state);
  }

  return { run, state };
}

function assertOpen(run: UserImport): UserImport {
  if (run.status !== "open") {
    throw new CliError("user_import_reverted", `Run ${run.id} is ${run.status} and takes no more batches. Import into a new run.`, undefined, { run_id: run.id });
  }
  return run;
}

/**
 * Makes a batch's imported users root members with their `root_roles`, mapped
 * through `--role-map`. The import API takes no root memberships (spec 46
 * §5.3), so each is added by `POST /v1/root/members` once its user exists. A
 * user who is a root member already is skipped, or given these roles with
 * `on_existing: update`. In a dry run the roles are checked and counted, and
 * nothing is called but the root's role list.
 */
async function grantRootRoles(
  api: PontiveApi,
  run: UserImport,
  batch: ImportUser[],
  answer: BatchAnswer,
  settings: ImportSettings,
  roleKeys: () => Promise<Set<string>>,
  report: ReportBuilder,
  dryRun: boolean,
): Promise<void> {
  for (const record of answer.records) {
    const row = batch[record.index];
    if (!row?.root_roles?.length || record.outcome === "failed") continue;
    const key = record.key ?? row.legacy_subject ?? row.external_id ?? row.email ?? `#${record.index}`;

    const mapped = mapRootRoles(row.root_roles, settings.roleMap);
    if ("unmapped" in mapped) {
      report.addRootFailure("role_not_mapped", key, mapped.unmapped);
      continue;
    }
    if (mapped.roles.includes("owner")) {
      report.addRootFailure("owner_requires_transfer", key, "owner");
      continue;
    }
    const known = await roleKeys();
    const missing = mapped.roles.find((role) => !known.has(role));
    if (missing !== undefined) {
      report.addRootFailure("role_not_found", key, missing);
      continue;
    }
    if (row.status === "deactivated") {
      report.addRootFailure("user_not_active", key);
      continue;
    }

    if (dryRun) {
      report.addRootMember("created");
      continue;
    }
    if (!record.user_id) {
      report.addRootFailure("user_not_found", key);
      continue;
    }

    try {
      try {
        await api.addRootMember(record.user_id, mapped.roles);
        report.addRootMember("created");
      } catch (error) {
        if (!(error instanceof CliError && error.extra.status === 409)) throw error;
        if (run.options?.on_existing !== "update") {
          report.addRootMember("skipped");
          continue;
        }
        await api.updateRootMember(record.user_id, mapped.roles);
        report.addRootMember("updated");
      }
    } catch (error) {
      // A refused row is reported; a refused key (401, 403) or an API that
      // stayed down stops the import, as it would for any batch.
      const status = error instanceof CliError ? error.extra.status : undefined;
      if (!(error instanceof CliError) || typeof status !== "number" || status < 400 || status >= 500 || status === 401 || status === 403 || status === 429) {
        throw error;
      }
      report.addRootFailure(error.code, key);
    }
  }
}

/** One pass over the rows: every batch dry-run, or applied from where the state says. */
async function pass(
  api: PontiveApi,
  run: UserImport,
  source: RowSource,
  settings: ImportSettings,
  io: ImportIo,
  dryRun: boolean,
  state: ImportState | undefined,
): Promise<ReportData> {
  const report = new ReportBuilder(dryRun, run.id);
  const mapped = new Set(run.options?.identity_connections?.map((c) => c.connection_type) ?? []);
  const hasTotpApps = (run.options?.totp_app_ids?.length ?? 0) > 0;
  const label = dryRun ? "Dry run" : "Applying";

  const prepared = async function* (): AsyncGenerator<ImportUser> {
    for await (const user of source.users()) {
      if (user.legacy_subject && !run.migration_source_id) {
        throw new CliError(
          "migration_source_required",
          "The rows carry legacy_subject, which needs a migration source on the run. Create one with pontive migrate source create, then pass --source msrc_….",
        );
      }
      yield filterTotp(filterIdentities(user, mapped, report.identitiesNotImported), hasTotpApps, report);
    }
  };

  // Read once per pass, and only when a row names root roles.
  let rootRoleKeys: Promise<Set<string>> | undefined;
  const roleKeys = () => (rootRoleKeys ??= api.listRootRoleKeys());

  let n = 0;
  let rows = 0;
  for await (const batch of userBatches(prepared())) {
    n++;
    rows += batch.length;
    if (!dryRun && state && n <= state.users_batches_applied) continue;
    const sent = batch.map(withoutRootRoles);
    const answer = await api.importUsers(run.id, sent, dryRun);
    report.addUsers(answer, sent);
    // Before the batch is marked applied: a resumed import sends it again,
    // its users come back skipped with their ids, and their grants are retried.
    await grantRootRoles(api, run, batch, answer, settings, roleKeys, report, dryRun);
    io.info(`${label}: users batch ${n} (${rows} rows) ${answer.counts.created} created, ${answer.counts.updated} updated, ${answer.counts.skipped} skipped, ${answer.counts.failed} failed`);
    if (!dryRun && state) {
      state.users_batches_applied = n;
      state.updated_at = io.now().toISOString();
      await saveState(settings.file!.path, state);
    }
  }
  report.summary = source.summary();

  if (!dryRun && state && state.phase === "users") {
    state.phase = "organizations";
    await saveState(settings.file!.path, state);
  }

  const local: LocalMemberFailure[] = [];
  const mappedOrgs = async function* (): AsyncGenerator<ImportOrganization> {
    for await (const organization of source.organizations()) {
      const { organization: out, failures } = mapRoles(organization, settings.roleMap);
      local.push(...failures);
      yield out;
    }
  };

  n = 0;
  rows = 0;
  for await (const batch of organizationBatches(mappedOrgs())) {
    n++;
    rows += batch.length;
    if (!dryRun && state && n <= state.organizations_batches_applied) continue;
    const answer = await api.importOrganizations(run.id, batch, dryRun);
    report.addOrganizations(answer, batch);
    io.info(`${label}: organizations batch ${n} (${rows} rows) ${answer.counts.created} created, ${answer.counts.updated} updated, ${answer.counts.failed} failed`);
    if (!dryRun && state) {
      state.organizations_batches_applied = n;
      state.updated_at = io.now().toISOString();
      await saveState(settings.file!.path, state);
    }
  }
  report.addLocalFailures(local);

  if (!dryRun && state) {
    state.phase = "done";
    await saveState(settings.file!.path, state);
  }

  return report.build();
}

export async function runImport(api: PontiveApi, source: RowSource, settings: ImportSettings, io: ImportIo): Promise<ImportResult> {
  const { run, state } = await resolveRun(api, settings, io);

  const dry = await pass(api, run, source, settings, io, true, undefined);
  if (!settings.apply) return { run, dry_run: dry };

  for (const line of renderReport(dry)) io.info(line);
  const rows =
    dry.users.created + dry.users.updated + dry.organizations.created + dry.organizations.updated + dry.organizations.pending_users + dry.root_members.created;
  const failing = dry.users.failed + dry.organizations.failed + dry.root_members.failed;
  const question = `Apply to run ${run.id}: ${rows} rows written${failing > 0 ? `, ${failing} failing` : ""}?`;
  if (!(await io.confirm(question))) {
    throw cancelled("Not applied. The dry run above is what --apply would do; pass --yes to apply without asking.", { run_id: run.id, dry_run: dry });
  }

  const applied = await pass(api, run, source, settings, io, false, state);
  const after = await api.getRun(run.id);
  return { run: after, dry_run: dry, applied, run_counts: after.counts };
}
