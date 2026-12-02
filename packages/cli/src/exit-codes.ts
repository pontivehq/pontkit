/**
 * The CLI's exit codes. Stable: agents branch on them (spec 47 §6.4), so a
 * code is never renumbered or reused for something else.
 */
export const ExitCode = {
  /** Done. */
  Success: 0,
  /** Anything else that went wrong. */
  Error: 1,
  /** The user, or a missing `--yes` in agent mode, declined. */
  Cancelled: 2,
  /** Pontive rate limited the call; the JSON carries `retry_after` in seconds. */
  RateLimited: 3,
  /** The command needs a signed-in Pontive account (`pontive login`). */
  SignInRequired: 4,
  /** The unclaimed instance expired or was claimed by someone else. */
  ExpiredOrClaimedAway: 5,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];
