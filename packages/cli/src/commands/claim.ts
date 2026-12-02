import type { Command, CommandResult, Context } from "../command";
import { CliError } from "../errors";
import { ExitCode } from "../exit-codes";
import { apiFor, humanDate, isExpired, markClaimed } from "../keyless";
import { KEYLESS_FILE, readKeyless } from "../project/files";

/**
 * `pontive claim` (spec 47 §6.4, §7.2): mint a claim link with the claim
 * token, open it (print it in agent mode or without a browser), and poll until
 * the instance reads `claimed`. The token itself is never printed: the link
 * carries a single-use, one-hour code instead.
 */

const POLL_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_SECONDS = 300;

function claimed(instanceId: string): CommandResult {
  return {
    data: { instance_id: instanceId, status: "claimed" },
    human: [`Instance ${instanceId} is claimed. Your keys keep working; nothing in your app changes.`],
  };
}

function timeoutSeconds(ctx: Context): number {
  const raw = ctx.values.timeout;
  if (raw === undefined) return DEFAULT_TIMEOUT_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new CliError("invalid_arguments", "--timeout must be a whole number of seconds.");
  return n;
}

async function run(ctx: Context): Promise<CommandResult> {
  const timeout = timeoutSeconds(ctx);
  const keyless = await readKeyless(ctx.cwd);
  if (!keyless) {
    throw new CliError("no_unclaimed_instance", `No ${KEYLESS_FILE} here, so no unclaimed instance to claim. Run pontive init first.`);
  }
  if (!keyless.claim_token) return claimed(keyless.instance_id);
  if (isExpired(keyless, ctx.now())) {
    throw new CliError(
      "instance_expired",
      `The unclaimed instance ${keyless.instance_id} expired on ${humanDate(keyless.expires_at)}. Run pontive init --reset for a new one.`,
      ExitCode.ExpiredOrClaimedAway,
      { instance_id: keyless.instance_id },
    );
  }

  const api = apiFor(ctx);
  let link;
  try {
    link = await api.mintClaimLink(keyless.instance_id, keyless.claim_token);
  } catch (error) {
    if (error instanceof CliError && error.code === "instance_claimed") {
      await markClaimed(ctx);
      return claimed(keyless.instance_id);
    }
    throw error;
  }

  const opened = ctx.agentMode ? false : await ctx.openUrl(link.url);
  // Printed straight away, so the link reaches the user even if the wait below is cut short.
  ctx.out.info(
    opened
      ? `Opened the claim page in your browser. If it did not open: ${link.url}`
      : `Open this link to claim the instance (valid until ${link.expires_at}, once):\n  ${link.url}`,
  );

  const pending = (waited: number): CommandResult => ({
    data: {
      instance_id: keyless.instance_id,
      status: "unclaimed",
      claim_url: link.url,
      claim_url_expires_at: link.expires_at,
      expires_at: keyless.expires_at,
      waited_seconds: waited,
    },
    human: [
      `Not claimed yet. The link works until ${link.expires_at}: ${link.url}`,
      "The instance keeps working meanwhile; run pontive status to check, or pontive claim for a new link.",
    ],
  });

  if (ctx.values["no-wait"] === true || timeout === 0) return pending(0);

  ctx.out.info("Waiting for the claim…");
  const started = ctx.now().getTime();
  for (;;) {
    const elapsed = ctx.now().getTime() - started;
    if (elapsed >= timeout * 1000) return pending(Math.round(elapsed / 1000));

    await ctx.sleep(Math.min(POLL_INTERVAL_MS, timeout * 1000 - elapsed), ctx.signal);

    const status = await api.getUnclaimed(keyless.instance_id, keyless.claim_token);
    if (status.status === "claimed") {
      await markClaimed(ctx);
      return claimed(keyless.instance_id);
    }
  }
}

export const command: Command = {
  name: "claim",
  summary: "Claim this app's unclaimed instance into your Pontive workspace",
  help: `Mints a claim link (single use, valid for an hour), opens it in your browser
(prints it in agent mode or when there is no browser), and waits up to
5 minutes for the claim. Once claimed, the claim token is removed from
${KEYLESS_FILE}. The instance's keys keep working throughout.

Options:
  --no-wait            Print the link and return without waiting
  --timeout <seconds>  How long to wait for the claim (default ${DEFAULT_TIMEOUT_SECONDS})`,
  options: {
    "no-wait": { type: "boolean" },
    timeout: { type: "string" },
  },
  run,
};
