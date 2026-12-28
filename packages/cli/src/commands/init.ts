import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { envVarsFor } from "@pontive/server/keyless";
import { apiBaseUrl, type CreateUnclaimedInstanceRequest, type UnclaimedInstance } from "../api";
import { confirm, type Command, type CommandResult, type Context } from "../command";
import { CliError, canceled } from "../errors";
import { ExitCode } from "../exit-codes";
import { decryptSecrets, ephemeralKey, type ProvisionedSecrets } from "../jwe";
import { apiFor, box, humanDate, isExpired } from "../keyless";
import { loadLogin } from "../login";
import { API_FRAMEWORKS, FRAMEWORKS, detectProject, envFileIn, envFileOf, installCommand, isInstalled, projectName, type Project } from "../project/detect";
import {
  ENV_FILE,
  GITIGNORE_ENTRIES,
  KEYLESS_FILE,
  ensureGitignore,
  generateSessionSecret,
  readEnvLocal,
  readKeyless,
  withLock,
  writeEnv,
  writeKeylessRecord,
  type EnvWrite,
  type KeylessRecord,
} from "../project/files";
import { MCP_AGENTS, agentFromProject, isMcpAgent, mcpConfigFile, mcpManualStep, mcpUrl, writeMcpConfig, type McpAgent } from "../project/mcp";
import { apiBaseName, createApp, ensureApi, identifierFromName } from "../project/instance-api";
import { apiUrlVariable, overwrites, scaffoldPlan, signInUrl, writeSteps, type GuideChoice, type ScaffoldPlan } from "../project/scaffold";

/**
 * `pontive init` (spec 47 §6.4, pontive-spec 61 D11): detect the framework,
 * install what its guide installs and write the guide's files from
 * @pontive/quickstarts, the bytes the dashboard and the docs show, in any
 * language; then give the app an instance. Signed out, that is a new
 * unclaimed development instance (§5.1), always provisioned with an
 * encryption key so its secrets come back sealed to this process, or the
 * instance of another folder (`--instance`, or a parent's .pontive/): an app
 * and its API in two folders share one.
 */

interface InstanceOutcome {
  status: "provisioned" | "reused" | "configured" | "joined";
  instance_id?: string;
  region?: string;
  issuer?: string;
  app_id?: string;
  expires_at?: string;
  claimed?: boolean;
  /** Joined: the folder whose instance it is, from this one. */
  from?: string;
}

function option(ctx: Context, name: string): string | undefined {
  const value = ctx.values[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The guide to scaffold: --framework (a sign-in guide's id, or an API guide's,
 * `express-api`, which is --api), --api and --calls-api.
 */
function guideChoice(ctx: Context): GuideChoice & { framework?: string } {
  let framework = option(ctx, "framework");
  let api = ctx.values.api === true;
  if (framework?.endsWith("-api") && API_FRAMEWORKS.includes(framework.slice(0, -4))) {
    framework = framework.slice(0, -4);
    api = true;
  }
  if (framework !== undefined && !FRAMEWORKS.includes(framework)) {
    throw new CliError("invalid_arguments", `--framework must be one of ${FRAMEWORKS.join(", ")}, or an API's: ${API_FRAMEWORKS.map((f) => `${f}-api`).join(", ")}.`);
  }

  const callsApi = option(ctx, "calls-api");
  if (callsApi !== undefined && !API_FRAMEWORKS.includes(callsApi)) {
    throw new CliError("invalid_arguments", `--calls-api is your API's framework: one of ${API_FRAMEWORKS.join(", ")}.`);
  }
  if (api && callsApi !== undefined) {
    throw new CliError("invalid_arguments", "--api sets up an API and --calls-api an app that calls one: pass one of them.");
  }

  const signIn = option(ctx, "sign-in");
  if (signIn !== undefined && signIn !== "hosted" && signIn !== "embedded") {
    throw new CliError("invalid_arguments", "--sign-in is hosted (Pontive's sign-in page) or embedded (the widgets on your own pages).");
  }
  if (api && signIn !== undefined) {
    throw new CliError("invalid_arguments", "--sign-in is for an app: an API has no sign-in screen.");
  }

  return { ...(framework ? { framework } : {}), api, ...(callsApi ? { callsApi } : {}), ...(signIn ? { signIn } : {}) };
}

type TenancyMode = "b2b" | "b2c";

/**
 * The tenancy mode to provision with (spec 47 §6.4, 54 §3 point 16): `--tenancy-mode`, else
 * `PONTIVE_TENANCY_MODE` from the environment or ${ENV_FILE}, else none, which the API takes as
 * `b2c`. Anything else is refused: a typo never provisions a b2c instance for a b2b app.
 */
function tenancyOption(ctx: Context, envFile: Map<string, string>): TenancyMode | undefined {
  const flag = option(ctx, "tenancy-mode");
  if (flag !== undefined) {
    if (flag !== "b2b" && flag !== "b2c") throw new CliError("invalid_arguments", "--tenancy-mode must be b2b or b2c.");
    return flag;
  }
  const value = ctx.env.PONTIVE_TENANCY_MODE?.trim() || envFile.get("PONTIVE_TENANCY_MODE")?.trim() || undefined;
  if (value === undefined) return undefined;
  if (value !== "b2b" && value !== "b2c") throw new CliError("invalid_arguments", `PONTIVE_TENANCY_MODE must be b2b or b2c, not ${JSON.stringify(value)}.`);
  return value;
}

/** The region in a secret key: `pontive_sk_[sandbox_]<region>_…`. */
function regionOfKey(secretKey: string | undefined): string | undefined {
  return secretKey ? /^pontive_sk_(?:sandbox_)?([a-z]{2})_/.exec(secretKey)?.[1] : undefined;
}

async function install(ctx: Context, project: Project, plan: ScaffoldPlan): Promise<string[]> {
  const missing = plan.packages.filter((p) => !isInstalled(project, p));
  if (missing.length === 0 || ctx.values["skip-install"] === true) return [];

  // pip outside a virtual environment is left to the developer: the plan's next steps say how.
  const command = installCommand(project, missing);
  if (!command) return [];

  const [program, args] = command;
  ctx.out.info(`Installing ${missing.join(", ")} with ${project.packageManager}…`);
  const code = await ctx.exec(program, args, { cwd: ctx.cwd });
  if (code !== 0) {
    throw new CliError("install_failed", `${project.packageManager} install of ${missing.join(", ")} failed (exit ${code}). Install it yourself and run pontive init --skip-install.`);
  }

  return missing;
}

async function provision(
  ctx: Context,
  project: Project,
  plan: ScaffoldPlan,
  tenancy: TenancyMode | undefined,
): Promise<{ response: UnclaimedInstance; secrets: ProvisionedSecrets }> {
  const key = await ephemeralKey();
  const region = option(ctx, "region") ?? ctx.env.PONTIVE_REGION;

  const body: CreateUnclaimedInstanceRequest = {
    name: option(ctx, "name") ?? projectName(project),
    ...(region ? { region } : {}),
    ...(tenancy ? { tenancy_mode: tenancy } : {}),
    ...(plan.app ? { app: { type: plan.app.type, redirect_uris: plan.app.redirectUris } } : {}),
    encryption_key: key.publicJwk,
    client: { name: "pontive-cli", version: ctx.version, ...(ctx.agent ? { agent: ctx.agent } : {}) },
  };

  ctx.out.info("Creating an unclaimed development instance…");
  // One key for the call and every retry of it, so a retry never makes a second instance.
  const response = await apiFor(ctx).provision(body, randomUUID());

  let secrets: ProvisionedSecrets;
  if (response.encrypted_secrets) {
    secrets = await decryptSecrets(response.encrypted_secrets, key);
  } else if (response.secret_key && response.claim_token) {
    secrets = { secret_key: response.secret_key, claim_token: response.claim_token, ...(response.client_secret ? { client_secret: response.client_secret } : {}) };
  } else {
    throw new CliError("invalid_response", "Pontive answered without the instance's secrets.");
  }

  if (plan.app?.type === "web" && !secrets.client_secret) {
    throw new CliError("invalid_response", "Pontive answered a web app without its client secret.");
  }

  return { response, secrets };
}

const REPLACED_ON_RESET = new Set([
  "PONTIVE_ISSUER",
  "PONTIVE_CLIENT_ID",
  "PONTIVE_CLIENT_SECRET",
  "PONTIVE_SECRET_KEY",
  "PONTIVE_INSTANCE_ID",
  "PONTIVE_TENANCY_MODE",
  "PONTIVE_API_IDENTIFIER",
]);

/**
 * The §6.1 variables, as pontkit's dev server writes them (envVarsFor), from
 * the decrypted secrets. A session secret only for a web app, the one that
 * seals a session; one already in .env.local is reused. An API's folder gets
 * no app's. PONTIVE_TENANCY_MODE
 * when the instance is not b2c, so keyless mode provisions in the same mode,
 * and over a line already there, which --reset replaces.
 */
function envVars(response: UnclaimedInstance, secrets: ProvisionedSecrets, envFile: Map<string, string>, plan: ScaffoldPlan): Record<string, string | undefined> {
  const vars = envVarsFor({ ...response, ...secrets }, envFile.get("PONTIVE_SESSION_SECRET") || generateSessionSecret());
  if (!secrets.client_secret) delete vars.PONTIVE_SESSION_SECRET;
  // An API signs nobody in: it needs the issuer, and the secret key keeps the instance this folder's.
  if (!plan.app) {
    delete vars.PONTIVE_CLIENT_ID;
    delete vars.PONTIVE_CLIENT_SECRET;
    delete vars.PONTIVE_SESSION_SECRET;
  }
  const mode = response.tenancy_mode || "b2c";
  if (mode !== "b2c" || envFile.has("PONTIVE_TENANCY_MODE")) vars.PONTIVE_TENANCY_MODE = mode;
  return vars;
}

type Provisioned = { kind: "raced"; keyless: KeylessRecord } | { kind: "new"; keyless: KeylessRecord; env: EnvWrite; secretKey: string };

interface McpOutcome {
  agent: McpAgent;
  written: boolean;
  file?: string;
  url: string;
  reason?: string;
}

async function connectMcp(ctx: Context, secretKey: string | undefined, region: string | undefined, nextSteps: string[]): Promise<McpOutcome | null> {
  if (ctx.values["no-mcp"] === true || !secretKey || !region) return null;

  const requested = option(ctx, "mcp");
  if (requested !== undefined && !isMcpAgent(requested)) {
    throw new CliError("invalid_arguments", `--mcp must be one of ${MCP_AGENTS.join(", ")}.`);
  }
  const agent = (requested as McpAgent | undefined) ?? (isMcpAgent(ctx.agent) ? ctx.agent : agentFromProject(ctx.cwd));
  if (!agent) return null;

  const url = mcpUrl(apiBaseUrl(ctx.env), ctx.env);
  const file = mcpConfigFile(agent);
  if (!file) {
    nextSteps.push(mcpManualStep(agent, url));
    return { agent, written: false, url, reason: "no project-level config for this agent" };
  }

  // The secret key in a file outside .env.local and .pontive/: agent mode needs --yes for it.
  const consent = ctx.yes || (!ctx.agentMode && requested !== undefined) || (await confirm(ctx, `Connect ${agent} to Pontive's MCP server, writing the secret key to ${file} (gitignored)?`));
  if (!consent) {
    nextSteps.push(ctx.agentMode ? `Run pontive init --yes to write the Pontive MCP server to ${file}.` : mcpManualStep(agent, url));
    return { agent, written: false, file, url, reason: ctx.agentMode ? "needs --yes" : "declined" };
  }

  const result = await writeMcpConfig(ctx.cwd, agent, url, secretKey);
  if (!result.written) {
    nextSteps.push(result.manual);
    return { agent, written: false, file: result.file, url, reason: result.reason };
  }

  nextSteps.push(`Restart ${agent} to load the Pontive MCP server from ${file}.`);
  return { agent, written: true, file, url };
}

/** Another folder's instance, which this one joins (pontive-spec 61 D11). */
interface Source {
  dir: string;
  /** From this folder, for people: `../my-app`. */
  rel: string;
  issuer: string;
  secretKey: string;
  instanceId?: string;
  region?: string;
  apiIdentifier?: string;
  /** Named with --instance, rather than found in a parent. */
  explicit: boolean;
}

/** The nearest parent folder with a .pontive/ of its own. */
function parentWithInstance(cwd: string): string | undefined {
  for (let dir = dirname(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, KEYLESS_FILE))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

async function findSource(ctx: Context, named: string | undefined): Promise<Source | undefined> {
  const dir = named !== undefined ? resolve(ctx.cwd, named) : parentWithInstance(ctx.cwd);
  if (dir === undefined) return undefined;

  const rel = relative(ctx.cwd, dir) || ".";
  const envName = envFileIn(dir, ctx.env);
  const [env, keyless] = await Promise.all([readEnvLocal(dir, envName), readKeyless(dir)]);
  const issuer = env.get("PONTIVE_ISSUER") || keyless?.issuer;
  const secretKey = env.get("PONTIVE_SECRET_KEY");
  if (!issuer || !secretKey) {
    throw new CliError(
      "instance_not_found",
      `${rel} has no Pontive instance of its own (PONTIVE_ISSUER and PONTIVE_SECRET_KEY in its ${envName}): run pontive init there first, or name the folder that has it.`,
    );
  }
  if (keyless?.claim_token && isExpired(keyless, ctx.now())) {
    throw new CliError(
      "instance_expired",
      `The unclaimed instance ${keyless.instance_id} of ${rel} expired on ${humanDate(keyless.expires_at)}. Run pontive init --reset there for a new one.`,
      ExitCode.ExpiredOrClaimedAway,
      { instance_id: keyless.instance_id },
    );
  }

  const instanceId = env.get("PONTIVE_INSTANCE_ID") || keyless?.instance_id;
  const region = keyless?.region ?? regionOfKey(secretKey);
  const apiIdentifier = env.get("PONTIVE_API_IDENTIFIER");
  return {
    dir,
    rel,
    issuer,
    secretKey,
    ...(instanceId ? { instanceId } : {}),
    ...(region ? { region } : {}),
    ...(apiIdentifier ? { apiIdentifier } : {}),
    explicit: named !== undefined,
  };
}

/** Joins the source's instance: a sign-in guide's app made on it, an API's folder only its issuer. Writes no keyless record: the claim token stays where it is. */
async function joinInstance(ctx: Context, project: Project, plan: ScaffoldPlan, source: Source, envFile: Map<string, string>): Promise<{ instance: InstanceOutcome; env: EnvWrite }> {
  const vars: Record<string, string | undefined> = {
    PONTIVE_ISSUER: source.issuer,
    ...(source.instanceId ? { PONTIVE_INSTANCE_ID: source.instanceId } : {}),
  };

  let appId: string | undefined;
  if (plan.app) {
    ctx.out.info(`Creating the app on ${source.rel}'s instance…`);
    const created = await createApp(ctx, source.secretKey, { name: projectName(project), ...plan.app });
    appId = created.appId;
    vars.PONTIVE_CLIENT_ID = created.appId;
    if (created.clientSecret) {
      vars.PONTIVE_CLIENT_SECRET = created.clientSecret;
      vars.PONTIVE_SESSION_SECRET = envFile.get("PONTIVE_SESSION_SECRET") || generateSessionSecret();
    }
  }

  const env = await writeEnv(ctx.cwd, vars, {
    comment: `Pontive: the instance of ${source.rel}${source.instanceId ? ` (${source.instanceId})` : ""}`,
    file: envFileOf(project.framework),
  });

  return {
    instance: {
      status: "joined",
      issuer: source.issuer,
      from: source.rel,
      ...(source.instanceId ? { instance_id: source.instanceId } : {}),
      ...(source.region ? { region: source.region } : {}),
      ...(appId ? { app_id: appId } : {}),
    },
    env,
  };
}

function merge(a: EnvWrite, b: EnvWrite): EnvWrite {
  return { added: [...a.added, ...b.added], kept: [...a.kept, ...b.kept], replaced: [...a.replaced, ...b.replaced] };
}

function needs(plan: ScaffoldPlan, variable: string): boolean {
  return (plan.guide.env.variables as readonly string[]).includes(variable);
}

async function run(ctx: Context): Promise<CommandResult> {
  const reset = ctx.values.reset === true;
  const choice = guideChoice(ctx);
  const project = detectProject(ctx.cwd, choice.framework, ctx.env);
  const plan = scaffoldPlan(project, choice);
  // Where the keys go: the env file the framework loads (Nuxt's .env, else .env.local).
  const envName = envFileOf(project.framework);
  const nextSteps = [...plan.nextSteps];
  const named = option(ctx, "instance");

  if (reset && named !== undefined) throw new CliError("invalid_arguments", "--reset makes a new instance and --instance uses another folder's: pass one of them.");
  if (reset && !(await confirm(ctx, `Provision a new unclaimed instance and point ${envName} at it? The current instance is left to expire.`))) {
    throw canceled(ctx.agentMode ? "init --reset provisions a new instance; pass --yes to confirm." : "Cancelled.");
  }

  // Refuse an expired instance before touching anything: never provision a
  // second one over the first silently (spec 47 §6.2).
  const existing = await readKeyless(ctx.cwd);
  if (!reset && existing?.claim_token && isExpired(existing, ctx.now())) {
    throw new CliError(
      "instance_expired",
      `The unclaimed instance ${existing.instance_id} expired on ${humanDate(existing.expires_at)}, with its users. Run pontive init --reset for a new one.`,
      ExitCode.ExpiredOrClaimedAway,
      { instance_id: existing.instance_id },
    );
  }

  let envFile = await readEnvLocal(ctx.cwd, envName);
  const configuredIssuer = envFile.get("PONTIVE_ISSUER") || ctx.env.PONTIVE_ISSUER;
  const ownInstance = !reset && (existing !== null || Boolean(configuredIssuer));

  // Another folder's instance: --instance, or a parent's .pontive/ when this
  // folder has none. With an instance of its own, --instance only lends the
  // API's identifier, and must name the same instance.
  const source = reset || (ownInstance && named === undefined) ? undefined : await findSource(ctx, named);
  if (source && ownInstance) {
    const mine = existing?.instance_id ?? envFile.get("PONTIVE_INSTANCE_ID");
    const same = mine !== undefined && source.instanceId !== undefined ? mine === source.instanceId : source.issuer === (existing?.issuer ?? configuredIssuer);
    if (!same) {
      throw new CliError("invalid_arguments", `This folder has an instance of its own (${mine ?? configuredIssuer}), not ${source.rel}'s. Leave --instance out, or run pontive init in a folder without one.`);
    }
  }

  const installed = await install(ctx, project, plan);

  const replacing = overwrites(ctx.cwd, plan.steps);
  const overwrite =
    replacing.length > 0 && (await confirm(ctx, `Replace ${replacing.join(", ")} with the guide's? Yours ${replacing.length === 1 ? "is" : "are"} overwritten.`));
  const files = writeSteps(ctx.cwd, plan.steps, { overwrite });
  const signIn = signInUrl(plan, files.skipped);
  if (signIn) nextSteps.push(`Sign in at ${signIn}: your home page was kept, without the guide's sign-in link.`);
  for (const skipped of files.skipped) nextSteps.push(skipped.manual);
  // .gitignore first, so the secrets are never committable, even for a moment.
  const gitignore = await ensureGitignore(ctx.cwd, [envName, ...GITIGNORE_ENTRIES.filter((entry) => entry !== ENV_FILE)]);

  const tenancy = tenancyOption(ctx, envFile);

  let instance: InstanceOutcome;
  let env: EnvWrite = { added: [], kept: [], replaced: [] };
  let secretKey = envFile.get("PONTIVE_SECRET_KEY") || ctx.env.PONTIVE_SECRET_KEY;

  if (!reset && existing) {
    instance = {
      status: "reused",
      instance_id: existing.instance_id,
      region: existing.region,
      issuer: existing.issuer,
      app_id: existing.app_id,
      ...(existing.claim_token ? { expires_at: existing.expires_at } : { claimed: true }),
    };
  } else if (!reset && configuredIssuer) {
    instance = { status: "configured", issuer: configuredIssuer, ...(envFile.get("PONTIVE_INSTANCE_ID") ? { instance_id: envFile.get("PONTIVE_INSTANCE_ID") } : {}), region: regionOfKey(secretKey) };
  } else if (source) {
    ({ instance, env } = await joinInstance(ctx, project, plan, source, envFile));
    nextSteps.push(`The instance is ${source.rel}'s: claim it from there.`);
  } else {
    // Signed in (pontive login) would pick or create a project here and write
    // its keys. pontive login is not built yet, so there is no stored login
    // and every init is signed out (see ../login.ts).
    const login = await loadLogin(ctx.env);
    if (login) throw new CliError("not_supported", "Signed-in init is not supported by this version of the CLI.");

    const provisioned = await withLock<Provisioned>(ctx.cwd, async () => {
      // A dev server may have provisioned while we waited for the lock.
      const raced = reset ? null : await readKeyless(ctx.cwd);
      if (raced) return { kind: "raced", keyless: raced };

      const { response, secrets } = await provision(ctx, project, plan, tenancy);
      const keyless: KeylessRecord = {
        instance_id: response.instance_id,
        issuer: response.issuer,
        app_id: response.app_id,
        claim_token: secrets.claim_token,
        expires_at: response.expires_at,
        region: response.region,
      };
      // The claim token first: it is the instance's ownership.
      await writeKeylessRecord(ctx.cwd, keyless);
      const written = await writeEnv(ctx.cwd, envVars(response, secrets, envFile, plan), {
        replace: reset ? REPLACED_ON_RESET : undefined,
        file: envName,
        comment: `Pontive: unclaimed development instance ${response.instance_id}, deleted ${response.expires_at} unless claimed`,
      });

      return { kind: "new", keyless, env: written, secretKey: secrets.secret_key };
    });

    const k = provisioned.keyless;
    instance = {
      status: provisioned.kind === "new" ? "provisioned" : "reused",
      instance_id: k.instance_id,
      region: k.region,
      issuer: k.issuer,
      ...(plan.app ? { app_id: k.app_id } : {}),
      expires_at: k.expires_at,
    };
    if (provisioned.kind === "new") {
      env = provisioned.env;
      secretKey = provisioned.secretKey;
      if (env.kept.length > 0) ctx.out.warn(`${envName} already set ${env.kept.join(", ")}; those lines were left as they were.`);
    }
  }

  // The API the guide signs in for or protects (pontive-spec 61 §7.1): the
  // folder's own identifier, else the one the joined folder uses, else made
  // from the project's name; registered on a new instance, or wherever it is
  // not set yet, with the secret key at hand.
  let api: { identifier: string; created?: boolean } | undefined;
  envFile = await readEnvLocal(ctx.cwd, envName);
  if (needs(plan, "PONTIVE_API_IDENTIFIER")) {
    const name = apiBaseName(projectName(project));
    const identifier = envFile.get("PONTIVE_API_IDENTIFIER") || source?.apiIdentifier || identifierFromName(name);
    const key = secretKey || source?.secretKey;
    const fresh = instance.status === "provisioned" || instance.status === "joined" || !envFile.get("PONTIVE_API_IDENTIFIER");
    if (fresh && key) {
      ctx.out.info(`Registering the API ${identifier}…`);
      api = await ensureApi(ctx, key, name, identifier);
    } else {
      api = { identifier };
      if (!key && !envFile.get("PONTIVE_API_IDENTIFIER")) nextSteps.push(`Register the API ${identifier} on the instance (Products → APIs), with a read scope.`);
    }
    env = merge(env, await writeEnv(ctx.cwd, { PONTIVE_API_IDENTIFIER: identifier }, { replace: reset ? REPLACED_ON_RESET : undefined, file: envName }));
  }
  // Where the app calls its API: API_URL, or Nuxt's NUXT_API_URL.
  const urlVariable = apiUrlVariable(plan.guide);
  if (urlVariable && plan.apiGuide?.api) {
    env = merge(env, await writeEnv(ctx.cwd, { [urlVariable]: `http://localhost:${plan.apiGuide.api.port}` }, { file: envName }));
  }

  const mcp = instance.status === "joined" ? null : await connectMcp(ctx, secretKey, instance.region, nextSteps);

  // The other half is the folder whose instance this one joined when that folder has the API's identifier already.
  if (plan.pairStep && !source?.apiIdentifier) nextSteps.push(plan.pairStep);
  if (instance.expires_at) nextSteps.push(`Claim the instance before ${humanDate(instance.expires_at)} to keep it: npx pontive claim`);

  const what = plan.guide.job === "api" ? `your ${plan.guide.name} API` : plan.guide.name;
  const human = [
    `Pontive is set up for ${what} (${project.packageManager}).`,
    ...(installed.length > 0 ? [`Installed ${installed.join(", ")}.`] : []),
    ...files.written.map((f) => `Wrote ${f}`),
    ...files.skipped.map((s) => `Skipped ${s.path}: ${s.reason}`),
    ...(env.added.length + env.replaced.length > 0 ? [`Wrote ${[...env.added, ...env.replaced].join(", ")} to ${envName}`] : []),
    ...(instance.status === "provisioned" ? [`Wrote ${KEYLESS_FILE} (keep it private: it holds the claim token)`] : []),
    ...(gitignore.length > 0 ? [`Added ${gitignore.join(", ")} to .gitignore`] : []),
    ...(mcp?.written ? [`Wrote the Pontive MCP server to ${mcp.file}`] : []),
    ...(api?.created ? [`Registered the API ${api.identifier}, with read and write scopes.`] : []),
    "",
    instance.status === "configured"
      ? `Using the instance already configured in ${envName} (${instance.issuer}).`
      : instance.status === "joined"
        ? `Using the instance of ${instance.from}${instance.instance_id ? ` (${instance.instance_id})` : ""}, ${instance.issuer}${instance.app_id ? `, with a new app ${instance.app_id}` : ""}.`
        : `Instance ${instance.instance_id} (${instance.region}), ${instance.issuer}${instance.status === "reused" ? ", reused from " + KEYLESS_FILE : ""}.`,
    ...(instance.expires_at
      ? [
          "",
          ...box([
            `Unclaimed development instance. Pontive deletes it on ${humanDate(instance.expires_at)},`,
            "with its users. Run npx pontive claim to keep it.",
          ]),
        ]
      : []),
    "",
    "Next:",
    ...nextSteps.map((s) => `  - ${s}`),
  ];

  return {
    data: {
      framework: project.framework,
      guide: plan.guide.id,
      package_manager: project.packageManager,
      installed,
      files,
      gitignore,
      instance,
      ...(api ? { api } : {}),
      env: { added: env.added, kept: env.kept, replaced: env.replaced },
      mcp,
      ...(signIn ? { sign_in_url: signIn } : {}),
      next_steps: nextSteps,
    },
    human,
  };
}

export const command: Command = {
  name: "init",
  summary: "Add Pontive to this app or API, creating an unclaimed development instance when you have no account",
  help: `Detects the framework and writes its quick-start guide, the files the dashboard
shows: Next.js, React (Vite), Vue (Vite), Nuxt, TanStack Start, React Router,
Express, FastAPI, Flask, Django or Go. It installs
what the guide installs (npm, pnpm, yarn or bun; uv, poetry, or pip in the
project's virtual environment; go get), creates the guide's new files, edits
the framework's starter files where the guide's changes still fit, and replaces
a file of yours only when you agree (or --yes). Signed out, it then creates an
unclaimed development instance: its settings go to ${ENV_FILE} (.env for Nuxt,
the only one it loads, and React Router), its claim token to ${KEYLESS_FILE},
both gitignored.
It lasts 7 days unless claimed (pontive claim). Lines already in the env file
are never overwritten.

An app and its API in two folders share one instance: run init in one, then in
the other with --instance pointing at the first (a parent folder's .pontive/ is
found on its own). The API is registered on the instance, and its identifier
goes to PONTIVE_API_IDENTIFIER in both.

Options:
  --framework <name>     ${FRAMEWORKS.join(" | ")} (default: detected);
                         an API's, such as ${API_FRAMEWORKS[0]}-api, is --api
  --api                  Set up an API that accepts your app's access tokens
  --calls-api <name>     The app calls an API of yours, made with: ${API_FRAMEWORKS.join(" | ")}
  --sign-in <way>        hosted (Pontive's sign-in page) or embedded (the widgets on your own
                         pages), where the framework has both (default: the framework's guide's)
  --instance <folder>    Use the instance of the app or API in that folder
  --reset                Create a new unclaimed instance and point ${ENV_FILE} at it (asks first; --yes)
  --region <region>      us, eu, au or sg (default: PONTIVE_REGION, else nearest)
  --name <name>          The project's name (default: from package.json, pyproject.toml or go.mod)
  --tenancy-mode <mode>  b2c or b2b, the new instance's (default: PONTIVE_TENANCY_MODE, else b2c);
                         b2b for fine-grained authorization, which a b2c instance cannot enable
  --skip-install         Install nothing
  --mcp <agent>          Connect this agent to Pontive's MCP server: ${MCP_AGENTS.join(", ")}
  --no-mcp               Do not offer to connect an agent

Environment: PONTIVE_API_URL (default https://api.pontive.com), PONTIVE_REGION,
PONTIVE_TENANCY_MODE. A b2b instance's mode is written to ${ENV_FILE} as
PONTIVE_TENANCY_MODE, so the dev server's keyless mode provisions in it too.`,
  options: {
    reset: { type: "boolean" },
    framework: { type: "string" },
    api: { type: "boolean" },
    "calls-api": { type: "string" },
    "sign-in": { type: "string" },
    instance: { type: "string" },
    region: { type: "string" },
    name: { type: "string" },
    "tenancy-mode": { type: "string" },
    "skip-install": { type: "boolean" },
    mcp: { type: "string" },
    "no-mcp": { type: "boolean" },
  },
  run,
};
