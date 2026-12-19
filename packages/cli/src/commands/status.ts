import type { UnclaimedInstanceStatus } from "../api";
import type { Command, CommandResult, Context } from "../command";
import { CliError } from "../errors";
import { ExitCode } from "../exit-codes";
import { apiFor, humanDate, isExpired, markClaimed } from "../keyless";
import { envFileIn } from "../project/detect";
import { CONTRACT_VARIABLES, ENV_FILE, KEYLESS_FILE, readEnvLocal, readKeyless } from "../project/files";

/**
 * `pontive status` (spec 47 §6.4): the instance, its region, when it expires
 * or that it is claimed, and which PONTIVE_* variables are set. Names only:
 * a value is never printed.
 */

type State = "unclaimed" | "claimed" | "expired" | "configured" | "none";

async function run(ctx: Context): Promise<CommandResult> {
  const keyless = await readKeyless(ctx.cwd);
  // The env file the framework loads: Nuxt's .env, else .env.local.
  const envName = envFileIn(ctx.cwd, ctx.env);
  const envFile = await readEnvLocal(ctx.cwd, envName);

  const set = CONTRACT_VARIABLES.filter((name) => Boolean(envFile.get(name) || ctx.env[name]));
  const missing = CONTRACT_VARIABLES.filter((name) => !set.includes(name));
  const variables = { set, missing };

  let state: State;
  let live: UnclaimedInstanceStatus | undefined;
  let checked = false;

  if (!keyless) {
    state = envFile.get("PONTIVE_ISSUER") || ctx.env.PONTIVE_ISSUER ? "configured" : "none";
  } else if (!keyless.claim_token) {
    state = "claimed";
  } else if (ctx.values.offline === true) {
    state = isExpired(keyless, ctx.now()) ? "expired" : "unclaimed";
  } else {
    try {
      live = await apiFor(ctx).getUnclaimed(keyless.instance_id, keyless.claim_token);
      checked = true;
      state = live.status === "claimed" ? "claimed" : "unclaimed";
      if (state === "claimed") await markClaimed(ctx);
    } catch (error) {
      if (error instanceof CliError && error.exitCode === ExitCode.ExpiredOrClaimedAway) {
        checked = true;
        state = "expired";
      } else if (error instanceof CliError && error.exitCode === ExitCode.RateLimited) {
        throw error;
      } else {
        ctx.out.warn(`Could not reach Pontive (${error instanceof Error ? error.message : String(error)}); showing what is on disk.`);
        state = isExpired(keyless, ctx.now()) ? "expired" : "unclaimed";
      }
    }
  }

  const issuer = keyless?.issuer ?? envFile.get("PONTIVE_ISSUER") ?? ctx.env.PONTIVE_ISSUER;
  const instanceId = keyless?.instance_id ?? envFile.get("PONTIVE_INSTANCE_ID") ?? ctx.env.PONTIVE_INSTANCE_ID;
  const expiresAt = state === "unclaimed" || state === "expired" ? (live?.expires_at ?? keyless?.expires_at) : undefined;

  const instance =
    state === "none"
      ? null
      : {
          instance_id: instanceId ?? null,
          region: (typeof live?.region === "string" ? live.region : undefined) ?? keyless?.region ?? null,
          issuer: issuer ?? null,
          app_id: keyless?.app_id ?? envFile.get("PONTIVE_CLIENT_ID") ?? null,
          status: state,
          ...(expiresAt ? { expires_at: expiresAt } : {}),
          ...(live?.claimed_at ? { claimed_at: live.claimed_at } : {}),
          checked_with_pontive: checked,
        };

  const describe: Record<State, string> = {
    unclaimed: `unclaimed, deleted on ${expiresAt ? humanDate(expiresAt) : "?"} unless claimed (pontive claim)`,
    claimed: "claimed",
    expired: `expired${expiresAt ? ` on ${humanDate(expiresAt)}` : ""}; run pontive init --reset for a new one`,
    configured: `configured in ${envName}`,
    none: "none; run pontive init",
  };

  const human = [
    `Instance:  ${instance?.instance_id ?? "-"}`,
    `Region:    ${instance?.region ?? "-"}`,
    `Issuer:    ${instance?.issuer ?? "-"}`,
    `Status:    ${describe[state]}`,
    `Set:       ${set.length > 0 ? set.join(", ") : "-"}`,
    ...(missing.length > 0 ? [`Not set:   ${missing.join(", ")}`] : []),
    ...(keyless ? [] : [`(no ${KEYLESS_FILE})`]),
  ];

  return {
    exitCode: state === "expired" ? ExitCode.ExpiredOrClaimedAway : ExitCode.Success,
    data: { instance, variables },
    human,
  };
}

export const command: Command = {
  name: "status",
  summary: "Show this app's Pontive instance and which PONTIVE_* variables are set",
  help: `Shows the instance, its region, when it is deleted unless claimed (or that it
is claimed), and which PONTIVE_* variables ${ENV_FILE} (Nuxt's .env) or the
environment set.
Values are never printed. Exits 5 when the unclaimed instance has expired.

Options:
  --offline   Do not ask Pontive; show what is on disk`,
  options: {
    offline: { type: "boolean" },
  },
  run,
};
