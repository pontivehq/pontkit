import { PontiveApi, apiBaseUrl } from "./api";
import type { Context } from "./command";
import { readKeyless, withKeylessLock, writeKeyless, type KeylessFile } from "./project/files";

/** The API client for a command, with its retries tied to the command's clock and Ctrl-C. */
export function apiFor(ctx: Context): PontiveApi {
  return new PontiveApi({
    baseUrl: apiBaseUrl(ctx.env),
    fetch: ctx.fetch,
    sleep: ctx.sleep,
    now: ctx.now,
    signal: ctx.signal,
    userAgent: `pontive-cli/${ctx.version}`,
  });
}

export function isExpired(keyless: KeylessFile, now: Date): boolean {
  const at = Date.parse(keyless.expires_at);
  return !Number.isNaN(at) && at <= now.getTime();
}

/** The instance is claimed: its claim token is dead, so it is removed from keyless.json (spec 47 §6.4). */
export async function markClaimed(ctx: Context): Promise<void> {
  await withKeylessLock(ctx.cwd, { sleep: ctx.sleep, signal: ctx.signal }, async () => {
    const current = readKeyless(ctx.cwd);
    if (!current?.claim_token) return;
    const { claim_token: _dead, ...rest } = current;
    writeKeyless(ctx.cwd, rest);
  });
}

/** A date for people: 9 Dec 2026. */
export function humanDate(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Lines in a box, for the one notice people must not miss. */
export function box(lines: string[]): string[] {
  const width = Math.max(...lines.map((l) => l.length));
  return [`┌${"─".repeat(width + 2)}┐`, ...lines.map((l) => `│ ${l.padEnd(width)} │`), `└${"─".repeat(width + 2)}┘`];
}
