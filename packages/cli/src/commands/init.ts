import { randomUUID } from "node:crypto";
import { envVarsFor } from "@pontive/server/keyless";
import { apiBaseUrl, type CreateUnclaimedInstanceRequest, type UnclaimedInstance } from "../api";
import { confirm, type Command, type CommandResult, type Context } from "../command";
import { CliError, canceled } from "../errors";
import { ExitCode } from "../exit-codes";
import { decryptSecrets, ephemeralKey, type ProvisionedSecrets } from "../jwe";
import { apiFor, box, humanDate, isExpired } from "../keyless";
import { loadLogin } from "../login";
import { FRAMEWORKS, detectProject, installCommand, isInstalled, projectName, type Framework, type Project } from "../project/detect";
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
import { scaffoldPlan, writeScaffold, type ScaffoldPlan } from "../project/scaffold";

/**
 * `pontive init` (spec 47 §6.4): detect the framework, install the @pontive
 * package, write the auth route and middleware, then give the app an instance.
 * A Python or Go project gets the instance only. Signed out,
 * that is a new unclaimed development instance (§5.1), always provisioned
 * with an encryption key so its secrets come back sealed to this process.
 */

interface InstanceOutcome {
  status: "provisioned" | "reused" | "configured";
  instance_id?: string;
  region?: string;
  issuer?: string;
  app_id?: string;
  expires_at?: string;
  claimed?: boolean;
}

function option(ctx: Context, name: string): string | undefined {
  const value = ctx.values[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function frameworkOption(ctx: Context): Framework | undefined {
  const value = option(ctx, "framework");
  if (value === undefined) return undefined;
  if (!(FRAMEWORKS as readonly string[]).includes(value)) {
    throw new CliError("invalid_arguments", `--framework must be one of ${FRAMEWORKS.join(", ")}.`);
  }
  return value as Framework;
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

  const [command, args] = installCommand(project.packageManager, missing);
  ctx.out.info(`Installing ${missing.join(", ")} with ${project.packageManager}…`);
  const code = await ctx.exec(command, args, { cwd: ctx.cwd });
  if (code !== 0) {
    throw new CliError("install_failed", `${command} ${args.join(" ")} failed (exit ${code}). Install it yourself and run pontive init --skip-install.`);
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
    app: { type: plan.appType, ...(plan.redirectUris ? { redirect_uris: plan.redirectUris } : {}) },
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

  if (plan.appType === "web" && !secrets.client_secret) {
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
]);

/**
 * The §6.1 variables, as pontkit's dev server writes them (envVarsFor), from
 * the decrypted secrets. A session secret only for a web app, the one that
 * seals a session; one already in .env.local is reused. PONTIVE_TENANCY_MODE
 * when the instance is not b2c, so keyless mode provisions in the same mode,
 * and over a line already there, which --reset replaces.
 */
function envVars(response: UnclaimedInstance, secrets: ProvisionedSecrets, envFile: Map<string, string>): Record<string, string | undefined> {
  const vars = envVarsFor({ ...response, ...secrets }, envFile.get("PONTIVE_SESSION_SECRET") || generateSessionSecret());
  if (!secrets.client_secret) delete vars.PONTIVE_SESSION_SECRET;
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

async function run(ctx: Context): Promise<CommandResult> {
  const reset = ctx.values.reset === true;
  const project = detectProject(ctx.cwd, frameworkOption(ctx));
  const plan = scaffoldPlan(project);
  const nextSteps = [...plan.nextSteps];

  if (reset && !(await confirm(ctx, "Provision a new unclaimed instance and point .env.local at it? The current instance is left to expire."))) {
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

  const installed = await install(ctx, project, plan);
  const files = writeScaffold(ctx.cwd, plan.files);
  for (const skipped of files.skipped) if (skipped.manual) nextSteps.push(skipped.manual);
  // .gitignore first, so the secrets are never committable, even for a moment.
  const gitignore = await ensureGitignore(ctx.cwd, GITIGNORE_ENTRIES);

  const envFile = await readEnvLocal(ctx.cwd);
  const configuredIssuer = envFile.get("PONTIVE_ISSUER") || ctx.env.PONTIVE_ISSUER;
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
      const written = await writeEnv(ctx.cwd, envVars(response, secrets, envFile), {
        replace: reset ? REPLACED_ON_RESET : undefined,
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
      app_id: k.app_id,
      expires_at: k.expires_at,
    };
    if (provisioned.kind === "new") {
      env = provisioned.env;
      secretKey = provisioned.secretKey;
      if (env.kept.length > 0) ctx.out.warn(`${ENV_FILE} already set ${env.kept.join(", ")}; those lines were left as they were.`);
    }
  }

  const mcp = await connectMcp(ctx, secretKey, instance.region, nextSteps);

  if (instance.expires_at) nextSteps.push(`Claim the instance before ${humanDate(instance.expires_at)} to keep it: npx pontive claim`);

  const human = [
    `Pontive is set up for ${project.framework} (${project.packageManager}).`,
    ...(installed.length > 0 ? [`Installed ${installed.join(", ")}.`] : []),
    ...files.written.map((f) => `Wrote ${f}`),
    ...files.skipped.map((s) => `Skipped ${s.path}: ${s.reason}`),
    ...(env.added.length + env.replaced.length > 0 ? [`Wrote ${[...env.added, ...env.replaced].join(", ")} to ${ENV_FILE}`] : []),
    ...(instance.status === "provisioned" ? [`Wrote ${KEYLESS_FILE} (keep it private: it holds the claim token)`] : []),
    ...(gitignore.length > 0 ? [`Added ${gitignore.join(", ")} to .gitignore`] : []),
    ...(mcp?.written ? [`Wrote the Pontive MCP server to ${mcp.file}`] : []),
    "",
    instance.status === "configured"
      ? `Using the instance already configured in ${ENV_FILE} (${instance.issuer}).`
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
      package_manager: project.packageManager,
      installed,
      files,
      gitignore,
      instance,
      env: { added: env.added, kept: env.kept, replaced: env.replaced },
      mcp,
      next_steps: nextSteps,
    },
    human,
  };
}

export const command: Command = {
  name: "init",
  summary: "Add Pontive sign-in to this app, creating an unclaimed development instance when you have no account",
  help: `Detects the framework (Next.js, Vite + React, Express, plain Node), installs the
matching @pontive package, writes the auth route and middleware, and, signed out,
creates an unclaimed development instance: its settings go to ${ENV_FILE}, its
claim token to ${KEYLESS_FILE}, both gitignored. It lasts 7 days unless claimed
(pontive claim). Existing files and ${ENV_FILE} lines are never overwritten.

In a Python or Go project (pyproject.toml, requirements.txt, setup.py, Pipfile
or go.mod, and no package.json) it installs nothing and writes no code: only
the instance, ${ENV_FILE} and ${KEYLESS_FILE}, then how to add the SDK.

Options:
  --reset                Create a new unclaimed instance and point ${ENV_FILE} at it (asks first; --yes)
  --framework <name>     ${FRAMEWORKS.join(" | ")} (default: detected)
  --region <region>      us, eu or au (default: PONTIVE_REGION, else nearest)
  --name <name>          The project's name (default: from package.json, pyproject.toml or go.mod)
  --tenancy-mode <mode>  b2c or b2b, the new instance's (default: PONTIVE_TENANCY_MODE, else b2c);
                         b2b for fine-grained authorization, which a b2c instance cannot enable
  --skip-install         Do not install the @pontive package
  --mcp <agent>          Connect this agent to Pontive's MCP server: ${MCP_AGENTS.join(", ")}
  --no-mcp               Do not offer to connect an agent

Environment: PONTIVE_API_URL (default https://api.pontive.com), PONTIVE_REGION,
PONTIVE_TENANCY_MODE. A b2b instance's mode is written to ${ENV_FILE} as
PONTIVE_TENANCY_MODE, so the dev server's keyless mode provisions in it too.`,
  options: {
    reset: { type: "boolean" },
    framework: { type: "string" },
    region: { type: "string" },
    name: { type: "string" },
    "tenancy-mode": { type: "string" },
    "skip-install": { type: "boolean" },
    mcp: { type: "string" },
    "no-mcp": { type: "boolean" },
  },
  run,
};
