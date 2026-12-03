/**
 * `pontive migrate`: moving users from another system into a Pontive instance
 * (spec 46 §17). Subcommands: export, import, run, status, records, revert,
 * source.
 */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Command, CommandResult, Context, OptionsConfig } from "../command";
import { confirm } from "../command";
import { cancelled, CliError } from "../errors";
import { PontiveApi } from "./api";
import { EXPORTERS, exporter, runExport, type ExportContext, type ExportStats } from "./exporters";
import { flagString, flagStrings, loadOptional } from "./exporters/common";
import { FileWriter, fingerprint, readLines } from "./format";
import { readHashConfig } from "./hash-config";
import { fileSource, memorySource, runImport, type ImportResult, type ImportSettings, type RowSource } from "./importer";
import { parseIdentityConnections, parseRoleMap } from "./prepare";
import { renderReport } from "./report";
import { removeState } from "./state";
import { SOURCE_TYPES, type ImportOrganization, type ImportRecord, type ImportUser, type RunOptions } from "./types";

const options: OptionsConfig = {
  // export
  out: { type: "string", short: "o" },
  force: { type: "boolean" },
  // provider flags
  connection: { type: "string" },
  hashes: { type: "string" },
  csv: { type: "string" },
  "db-url": { type: "string" },
  "user-pool-id": { type: "string" },
  "external-id": { type: "string" },
  "skip-organizations": { type: "boolean" },
  // import and run
  run: { type: "string" },
  source: { type: "string" },
  name: { type: "string" },
  apply: { type: "boolean" },
  "on-existing": { type: "string" },
  "allow-weak-passwords": { type: "boolean" },
  "identity-connection": { type: "string", multiple: true },
  "totp-app": { type: "string", multiple: true },
  "no-events": { type: "boolean" },
  "role-map": { type: "string", multiple: true },
  "delete-after": { type: "boolean" },
  // records
  outcome: { type: "string" },
  kind: { type: "string" },
  // source
  type: { type: "string" },
  "hash-config": { type: "string" },
  "salt-separator": { type: "string" },
  rounds: { type: "string" },
  "mem-cost": { type: "string" },
  file: { type: "string" },
  email: { type: "string" },
};

const help = `Subcommands:
  export <provider> [--out pontive-users.ndjson] [provider flags]
      Writes the provider's users and organizations as pontive-users/v1 NDJSON
      (mode 0600: the file holds password hashes and TOTP secrets).
  import <file> [--run uimp_…] [--source msrc_…] [--apply] [--yes]
      Dry-runs the file against the instance; with --apply, applies it after
      the dry run and a confirmation. Resumable: progress is kept in
      .pontive-import-state.json beside the file.
  run <provider> [--source msrc_…] [--apply] [--yes]
      export and import in one go, with nothing written to disk.
  status [uimp_…]                       A run, or the latest runs.
  records <uimp_…> [--outcome failed] [--kind user|organization]
  revert <uimp_…> [--apply] [--yes]     Dry run, or deletes what the run created.
  source create --name <name> --type <source_type> [--hash-config <file>]
  source get|validate|delete <msrc_…>
  source update <msrc_…> [--name <name>] [--hash-config <file>]
  source list

Providers: ${[...EXPORTERS.values()].map((e) => `\n  ${e.provider.padEnd(9)} ${e.summary}`).join("")}

Provider flags:
  --external-id legacy|none     external_id = the source's user id (default), or unset
  --skip-organizations          auth0, clerk: users only
  --connection con_…            auth0: one database connection
  --hashes <file>               auth0: support's password hash export, decrypted
  --csv <file>                  clerk: the dashboard's user export
  --db-url <url>                supabase: prefer SUPABASE_DB_URL
  --user-pool-id <id>           cognito

Import options (fixed on a run once its first batch is applied):
  --name <name>                 The run's name
  --on-existing skip|update     A row matching an existing user (default skip)
  --allow-weak-passwords        Imported passwords that break the policy are not forced to change
  --identity-connection <type>=app_…:<slug>   Import external identities of that type (repeatable)
  --totp-app app_…              Store TOTP secrets under this app's issuer (repeatable)
  --no-events                   No pontive.user.created per imported user
  --role-map a=b,c=d            Organization and root roles; a member holding an unmapped
                                role is left out of the organization, a user holding an
                                unmapped root role is imported without root roles, and
                                both are reported (role_not_mapped)
  --delete-after                Delete the file and its state once applied

Source options:
  --type ${SOURCE_TYPES.join("|")}
  --hash-config <file>          firebase: the console's Password hash parameters
  --salt-separator, --rounds, --mem-cost   firebase, with the signer key in FIREBASE_SIGNER_KEY
  validate: --file <export> --email <user> checks the parameters against that
            user's hash, with their password in PONTIVE_SAMPLE_PASSWORD

Environment:
  PONTIVE_SECRET_KEY            The instance's secret key (required; never a flag)
  PONTIVE_MGMT_URL              Another management API (development), e.g. https://api.us.pontive-dev.com
  Each provider's own credentials, as listed above.`;

function api(ctx: Context): PontiveApi {
  return PontiveApi.fromEnv(ctx.env, {
    fetch: ctx.fetch,
    sleep: ctx.sleep,
    signal: ctx.signal,
    onRetry: (message) => ctx.out.info(message),
  });
}

function exportContext(ctx: Context): ExportContext {
  return {
    env: ctx.env,
    flags: ctx.values,
    cwd: ctx.cwd,
    fetch: ctx.fetch,
    sleep: ctx.sleep,
    signal: ctx.signal,
    info: (m) => ctx.out.info(m),
    warn: (m) => ctx.out.warn(m),
    now: ctx.now,
    load: (specifier, install) => loadOptional(ctx.cwd, specifier, install),
  };
}

/**
 * Writing needs consent: `--yes`, or a yes at the prompt. Agent mode and a
 * non-interactive stdin cannot be asked, so without `--yes` they are refused
 * before anything runs.
 */
function requireConsentAvailable(ctx: Context, what: string): void {
  if (ctx.yes || (!ctx.agentMode && ctx.interactive)) return;
  const why = ctx.agentMode ? "Agent mode never prompts" : "There is no terminal to ask on";
  throw cancelled(`${what} writes to the instance. ${why}: pass --yes to consent, after reading the dry run (run it without --apply).`, {
    hint: "Re-run without --apply to see the dry run, then with --apply --yes.",
  });
}

function runOptions(ctx: Context): { options: RunOptions; fromFlags: boolean } {
  const v = ctx.values;
  const onExisting = flagString(v, "on-existing") ?? "skip";
  if (onExisting !== "skip" && onExisting !== "update") throw new CliError("invalid_arguments", `--on-existing is skip or update; got "${onExisting}".`);
  const totpApps = flagStrings(v, "totp-app");
  for (const app of totpApps) if (!app.startsWith("app_")) throw new CliError("invalid_arguments", `--totp-app takes an app id (app_…); got "${app}".`);
  const connections = parseIdentityConnections(flagStrings(v, "identity-connection"));

  return {
    options: {
      on_existing: onExisting,
      password_policy_violation: v["allow-weak-passwords"] ? "allow" : "require_change",
      identity_connections: connections,
      totp_app_ids: totpApps,
      emit_events: !v["no-events"],
    },
    fromFlags: v["on-existing"] !== undefined || Boolean(v["allow-weak-passwords"]) || connections.length > 0 || totpApps.length > 0 || Boolean(v["no-events"]),
  };
}

function settings(ctx: Context, sourceType: string | undefined, file?: { path: string; sha256: string }): ImportSettings {
  const { options: opts, fromFlags } = runOptions(ctx);
  const runId = flagString(ctx.values, "run");
  const sourceId = flagString(ctx.values, "source");
  if (runId && !runId.startsWith("uimp_")) throw new CliError("invalid_arguments", `--run takes a run id (uimp_…); got "${runId}".`);
  if (sourceId && !sourceId.startsWith("msrc_")) throw new CliError("invalid_arguments", `--source takes a migration source id (msrc_…); got "${sourceId}".`);
  if (runId && sourceId) ctx.out.warn("--source is ignored with --run: the run already names its source.");

  const date = ctx.now().toISOString().slice(0, 10);
  return {
    runId,
    sourceId,
    name: flagString(ctx.values, "name") ?? `${sourceType ?? "pontive-users"} import ${date}`,
    options: opts,
    optionsFromFlags: fromFlags,
    roleMap: parseRoleMap(flagStrings(ctx.values, "role-map")),
    apply: ctx.values.apply === true,
    file,
  };
}

function importResult(result: ImportResult, extra: Record<string, unknown> = {}): CommandResult {
  const final = result.applied ?? result.dry_run;
  const human = renderReport(final);
  if (result.run_counts) {
    const c = result.run_counts;
    human.push("", `Run ${result.run.id} totals: ${Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  }
  return {
    data: {
      run_id: result.run.id,
      applied: result.applied !== undefined,
      report: final,
      ...(result.applied ? { dry_run_report: result.dry_run, run_counts: result.run_counts } : {}),
      ...extra,
    },
    human,
  };
}

const CREDENTIAL_WARNING = "This file holds password hashes and TOTP secrets: keep it private, never commit it, and delete it once imported (import --delete-after does).";

async function exportCommand(ctx: Context): Promise<CommandResult> {
  const e = exporter(ctx.positionals[1]);
  const out = resolve(ctx.cwd, flagString(ctx.values, "out") ?? "pontive-users.ndjson");
  const force = ctx.values.force === true;
  if (existsSync(out) && !force) throw new CliError("file_exists", `${out} exists. Pass --force to replace it, or --out another file.`);

  const writer = new FileWriter(out, force);
  let stats: ExportStats;
  try {
    stats = await runExport(e, exportContext(ctx), (line) => writer.write(line));
  } finally {
    await writer.close().catch(() => undefined);
  }

  ctx.out.warn(CREDENTIAL_WARNING);
  return {
    data: { provider: e.provider, file: out, export: stats.toJSON(), warning: CREDENTIAL_WARNING },
    human: [`Exported to ${out}.`, ...exportLines(stats), "", `Next: pontive migrate import ${basename(out)} (a dry run), then with --apply.`],
  };
}

function exportLines(stats: ExportStats): string[] {
  const s = stats.toJSON();
  const lines = [
    `  users: ${s.users}`,
    `  organizations: ${s.organizations} (${s.members} memberships)`,
    `  password users without a hash (they reset by email): ${s.password_users_without_hash}`,
  ];
  if (s.totp_not_exported > 0) lines.push(`  users with TOTP that could not be exported (they enroll again): ${s.totp_not_exported}`);
  for (const [reason, { count, keys }] of Object.entries(s.skipped_users)) {
    lines.push(`  users left out, ${reason}: ${count} (${keys.slice(0, 10).join(", ")}${count > 10 ? ", …" : ""})`);
  }
  for (const [key, count] of Object.entries(s.skipped_identities)) {
    const [reason, provider] = key.split(/:(.*)/s);
    lines.push(
      reason === "not_portable"
        ? `  ${provider} identities left out (not portable; they re-link by email): ${count}`
        : `  ${provider} identities left out (no Pontive connection type): ${count}`,
    );
  }
  for (const note of s.notes) lines.push(`  note: ${note}`);
  return lines;
}

async function importCommand(ctx: Context): Promise<CommandResult> {
  const name = ctx.positionals[1];
  if (!name) throw new CliError("invalid_arguments", "Name the file: pontive migrate import <file>.");
  const path = resolve(ctx.cwd, name);
  if (!existsSync(path)) throw new CliError("file_not_found", `${path} does not exist.`);
  if (ctx.values.apply) requireConsentAvailable(ctx, "import --apply");
  if (ctx.values["delete-after"] && !ctx.values.apply) throw new CliError("invalid_arguments", "--delete-after needs --apply.");

  let sourceType: string | undefined;
  for await (const line of readLines(path)) {
    if (line.kind === "header") sourceType = line.header.source_type;
    break;
  }

  const sha256 = await fingerprint(path);
  const result = await runImport(api(ctx), fileSource(path), settings(ctx, sourceType, { path, sha256 }), importIo(ctx));

  if (result.applied && ctx.values["delete-after"]) {
    await rm(path, { force: true });
    await removeState(path);
    ctx.out.info(`Deleted ${path} and its state.`);
  }
  return importResult(result);
}

function importIo(ctx: Context) {
  return {
    info: (m: string) => ctx.out.info(m),
    warn: (m: string) => ctx.out.warn(m),
    confirm: (q: string) => confirm(ctx, q),
    now: ctx.now,
  };
}

async function runCommand(ctx: Context): Promise<CommandResult> {
  const e = exporter(ctx.positionals[1]);
  if (ctx.values.apply) requireConsentAvailable(ctx, "run --apply");
  if (!flagString(ctx.values, "source") && !flagString(ctx.values, "run")) {
    throw new CliError(
      "migration_source_required",
      `Exported rows carry each user's ${e.provider} id as legacy_subject, which needs a migration source: pontive migrate source create --name "${e.provider}" --type ${e.sourceType}, then pass --source msrc_….`,
    );
  }
  const s = settings(ctx, e.sourceType);

  const users: ImportUser[] = [];
  const organizations: ImportOrganization[] = [];
  const stats = await runExport(e, exportContext(ctx), async (line) => {
    if (line.kind === "user") users.push(line.user);
    else if (line.kind === "organization") organizations.push(line.organization);
  });
  ctx.out.info(`Exported ${stats.users} users and ${stats.organizations} organizations from ${e.provider}.`);

  const source: RowSource = memorySource(users, organizations, stats.summary());
  const result = await runImport(api(ctx), source, s, importIo(ctx));
  const out = importResult(result, { provider: e.provider, export: stats.toJSON() });
  out.human = [`Exported from ${e.provider}:`, ...exportLines(stats), "", ...out.human];
  return out;
}

function runLines(run: { id: string; name: string; status: string; created_at: string; migration_source_id?: string | null; counts?: Record<string, number> }): string[] {
  const counts = Object.entries(run.counts ?? {})
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  return [`${run.id}  ${run.status}  ${run.name}  (created ${run.created_at}${run.migration_source_id ? `, source ${run.migration_source_id}` : ""})`, ...(counts ? [`  ${counts}`] : [])];
}

async function statusCommand(ctx: Context): Promise<CommandResult> {
  const id = ctx.positionals[1];
  const client = api(ctx);
  if (id) {
    const run = await client.getRun(id);
    return { data: { run }, human: [...runLines(run), `  options: ${JSON.stringify(run.options)}`] };
  }
  const page = await client.listRuns(1, 20);
  return {
    data: { runs: page.data, pagination: page.pagination },
    human: page.data.length === 0 ? ["No import runs."] : page.data.flatMap(runLines),
  };
}

async function recordsCommand(ctx: Context): Promise<CommandResult> {
  const id = ctx.positionals[1];
  if (!id) throw new CliError("invalid_arguments", "Name the run: pontive migrate records <uimp_…>.");
  const outcome = flagString(ctx.values, "outcome");
  const kind = flagString(ctx.values, "kind");
  if (outcome && !["created", "updated", "skipped", "failed"].includes(outcome)) {
    throw new CliError("invalid_arguments", `--outcome is created, updated, skipped or failed; got "${outcome}".`);
  }
  if (kind && kind !== "user" && kind !== "organization") throw new CliError("invalid_arguments", `--kind is user or organization; got "${kind}".`);

  const client = api(ctx);
  const records: ImportRecord[] = [];
  let total = 0;
  for (let page = 1; ; page++) {
    const answer = await client.listRecords(id, { page, limit: 100, outcome, kind });
    records.push(...answer.data);
    total = answer.pagination.total;
    if (page >= answer.pagination.total_pages || answer.data.length === 0) break;
  }

  const human = records.map((r) => {
    const errors = (r.errors ?? []).map((e) => `${e.code}${e.field ? ` ${e.field}` : ""}${e.message ? `: ${e.message}` : ""}`).join("; ");
    const root = r.root_member ? `  root member ${r.root_member.outcome} ${r.root_member.roles.join(",")}` : "";
    return `${r.kind.padEnd(12)} batch ${r.batch} #${r.index}  ${r.outcome.padEnd(7)} ${r.key}${r.reverted ? " (reverted)" : ""}${root}${errors ? `  ${errors}` : ""}`;
  });
  return { data: { run_id: id, total, records }, human: human.length > 0 ? human : ["No records."] };
}

async function revertCommand(ctx: Context): Promise<CommandResult> {
  const id = ctx.positionals[1];
  if (!id) throw new CliError("invalid_arguments", "Name the run: pontive migrate revert <uimp_…>.");
  const apply = ctx.values.apply === true;
  if (apply) requireConsentAvailable(ctx, "revert --apply");
  const client = api(ctx);

  const dry = await client.revert(id, true);
  const dryLines = [
    `Dry run of reverting ${id}: nothing was deleted.`,
    `  users to delete: ${dry.users_deleted}, organizations to delete: ${dry.organizations_deleted}, kept: ${dry.kept.length}${dry.remaining > 0 ? `, ${dry.remaining} more records after these` : ""}`,
    ...keptLines(dry.kept),
  ];
  if (!apply) return { data: { run_id: id, applied: false, dry_run: dry }, human: [...dryLines, "", `Delete them: pontive migrate revert ${id} --apply`] };

  for (const line of dryLines) ctx.out.info(line);
  if (!(await confirm(ctx, `Delete what run ${id} created? This cannot be undone.`))) throw cancelled("Not reverted.", { run_id: id, dry_run: dry });

  const total = { users_deleted: 0, organizations_deleted: 0, kept: [] as typeof dry.kept, calls: 0 };
  for (;;) {
    const answer = await client.revert(id, false);
    total.calls++;
    total.users_deleted += answer.users_deleted;
    total.organizations_deleted += answer.organizations_deleted;
    total.kept.push(...answer.kept);
    ctx.out.info(`Reverting: ${total.users_deleted} users and ${total.organizations_deleted} organizations deleted, ${answer.remaining} records remaining.`);
    if (answer.remaining === 0) break;
  }

  return {
    data: { run_id: id, applied: true, ...total },
    human: [`Reverted ${id}: ${total.users_deleted} users and ${total.organizations_deleted} organizations deleted, ${total.kept.length} kept.`, ...keptLines(total.kept)],
  };
}

function keptLines(kept: { user_id?: string; organization_id?: string; reason: string }[]): string[] {
  const byReason = new Map<string, string[]>();
  for (const k of kept) byReason.set(k.reason, [...(byReason.get(k.reason) ?? []), k.user_id ?? k.organization_id ?? "?"]);
  return [...byReason].map(([reason, ids]) => `  kept, ${reason}: ${ids.length} (${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ", …" : ""})`);
}

function sourceLines(s: { id: string; name: string; source_type: string; hash_config?: { firebase_scrypt?: unknown }; imported_passwords?: number }): string[] {
  const fb = s.hash_config?.firebase_scrypt as { rounds?: number; mem_cost?: number; signer_key_preview?: string } | null | undefined;
  return [
    `${s.id}  ${s.source_type}  ${s.name}${s.imported_passwords !== undefined ? `  (${s.imported_passwords} imported passwords pending)` : ""}`,
    ...(fb ? [`  firebase_scrypt: signer key ${fb.signer_key_preview ?? "set"}, rounds ${fb.rounds}, mem_cost ${fb.mem_cost}`] : []),
  ];
}

async function hashConfigFlags(ctx: Context, complete: boolean) {
  const file = flagString(ctx.values, "hash-config");
  const config = await readHashConfig(
    {
      file: file ? resolve(ctx.cwd, file) : undefined,
      saltSeparator: flagString(ctx.values, "salt-separator"),
      rounds: flagString(ctx.values, "rounds"),
      memCost: flagString(ctx.values, "mem-cost"),
      env: ctx.env,
    },
    complete,
  );
  return config ? { firebase_scrypt: config } : undefined;
}

async function sourceCommand(ctx: Context): Promise<CommandResult> {
  const action = ctx.positionals[1];
  const id = ctx.positionals[2];
  const client = api(ctx);
  const needId = () => {
    if (!id) throw new CliError("invalid_arguments", `Name the source: pontive migrate source ${action} <msrc_…>.`);
    return id;
  };

  switch (action) {
    case "list": {
      const page = await client.listSources();
      return { data: { sources: page.data, pagination: page.pagination }, human: page.data.length === 0 ? ["No migration sources."] : page.data.flatMap(sourceLines) };
    }
    case "get": {
      const s = await client.getSource(needId());
      return { data: { source: s }, human: sourceLines(s) };
    }
    case "create": {
      const name = flagString(ctx.values, "name");
      const type = flagString(ctx.values, "type");
      if (!name || !type) throw new CliError("invalid_arguments", "source create needs --name and --type.");
      if (!(SOURCE_TYPES as readonly string[]).includes(type)) throw new CliError("invalid_arguments", `--type is one of ${SOURCE_TYPES.join(", ")}.`);
      const hash = await hashConfigFlags(ctx, true);
      if (type === "firebase" && !hash) ctx.out.warn("A firebase source without --hash-config cannot verify imported Firebase hashes; add it with source update.");
      const s = await client.createSource({ name, source_type: type, hash_config: hash ?? {} });
      return { data: { source: s }, human: [`Created ${s.id}.`, ...sourceLines(s), "", `Import with --source ${s.id}.`] };
    }
    case "update": {
      const hash = await hashConfigFlags(ctx, false);
      const name = flagString(ctx.values, "name");
      if (!hash && !name) throw new CliError("invalid_arguments", "source update needs --name or hash parameters.");
      const s = await client.updateSource(needId(), { ...(name ? { name } : {}), ...(hash ? { hash_config: hash } : {}) });
      return { data: { source: s }, human: [`Updated ${s.id}.`, ...sourceLines(s)] };
    }
    case "validate": {
      const sourceId = needId();
      const sample = await validationSample(ctx);
      const answer = await client.validateSource(sourceId, sample ? { firebase_scrypt_sample: sample } : {});
      const failed = answer.checks.some((c) => c.status === "failed");
      return {
        exitCode: failed ? 1 : 0,
        data: { source_id: sourceId, checks: answer.checks },
        human: answer.checks.map((c) => `${c.status === "ok" ? "ok    " : "FAILED"} ${c.check}${c.detail ? `: ${c.detail}` : ""}`),
      };
    }
    case "delete": {
      const sourceId = needId();
      requireConsentAvailable(ctx, "source delete");
      if (!(await confirm(ctx, `Delete migration source ${sourceId} and its users' legacy identities?`))) throw cancelled("Not deleted.");
      await client.deleteSource(sourceId);
      return { data: { source_id: sourceId, deleted: true }, human: [`Deleted ${sourceId}.`] };
    }
    default:
      throw new CliError("invalid_arguments", "pontive migrate source create|get|update|validate|list|delete.");
  }
}

/** A known user's Firebase hash and salt from an export, with their password from PONTIVE_SAMPLE_PASSWORD. */
async function validationSample(ctx: Context): Promise<{ password: string; hash: string; salt: string } | undefined> {
  const file = flagString(ctx.values, "file");
  const email = flagString(ctx.values, "email");
  if (!file && !email) return undefined;
  if (!file || !email) throw new CliError("invalid_arguments", "validate takes --file and --email together.");
  const password = ctx.env.PONTIVE_SAMPLE_PASSWORD;
  if (!password) throw new CliError("invalid_arguments", "Set PONTIVE_SAMPLE_PASSWORD to that user's password; it is read from the environment only.");

  for await (const line of readLines(resolve(ctx.cwd, file))) {
    if (line.kind !== "user" || line.user.email?.toLowerCase() !== email.toLowerCase()) continue;
    const hash = line.user.password_hash;
    if (hash?.hasher !== "firebase_scrypt" || !hash.salt) throw new CliError("invalid_arguments", `${email} has no firebase_scrypt hash in ${file}.`);
    return { password, hash: hash.value, salt: hash.salt };
  }
  throw new CliError("invalid_arguments", `${email} is not in ${file}.`);
}

const SUBCOMMANDS: Record<string, (ctx: Context) => Promise<CommandResult>> = {
  export: exportCommand,
  import: importCommand,
  run: runCommand,
  status: statusCommand,
  records: recordsCommand,
  revert: revertCommand,
  source: sourceCommand,
};

export const migrate: Command = {
  name: "migrate",
  summary: "Move users and organizations from Auth0, Clerk, Supabase, Firebase or Cognito into Pontive",
  help,
  options,
  allowPositionals: true,
  async run(ctx) {
    const sub = ctx.positionals[0];
    const handler = sub ? SUBCOMMANDS[sub] : undefined;
    if (!handler) {
      throw new CliError("invalid_arguments", `pontive migrate ${Object.keys(SUBCOMMANDS).join("|")}. See pontive migrate --help.`);
    }
    return handler(ctx);
  },
};
