import { PontiveApi, apiBaseUrl } from "./api";
import type { Context } from "./command";
import { keylessExpired, readKeyless, withLock, writeKeylessRecord, type KeylessRecord } from "./project/files";

/** The API client for a command, its retries tied to the command's clock and Ctrl-C. */
export function apiFor(ctx: Context): PontiveApi {
  return new PontiveApi({ baseUrl: apiBaseUrl(ctx.env), fetch: ctx.fetch, sleep: ctx.sleep, signal: ctx.signal });
}

export function isExpired(keyless: KeylessRecord, now: Date): boolean {
  return keylessExpired(keyless, now.getTime());
}

/** The instance is claimed: its claim token is dead, so it is removed from keyless.json (spec 47 §6.4). */
export async function markClaimed(ctx: Context): Promise<void> {
  await withLock(ctx.cwd, async () => {
    const current = await readKeyless(ctx.cwd);
    if (!current?.claim_token) return;
    const { claim_token: _dead, ...rest } = current;
    await writeKeylessRecord(ctx.cwd, rest);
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
