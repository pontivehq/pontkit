import { sha256Hex } from "./oidc";

/**
 * One refresh per session, however many requests ask for it.
 *
 * With rotation on, every refresh spends the token it presents. A page that
 * fires several requests the moment its access token expires would otherwise
 * refresh once per request, and every request after the first would present a
 * token the first had already spent — which the issuer reads as theft.
 *
 * Two layers, in this process:
 *
 * - In flight: requests for the same refresh token share one call.
 * - Recently done: a request that arrives a moment later still holding the old
 *   cookie (its browser had not yet stored the new one) is handed the same
 *   result rather than spending the old token again.
 *
 * Across processes — several replicas of the app — the issuer's reuse grace
 * window covers the same race, so no shared lock is needed.
 */

/** How long a result is handed to late arrivals. Matches the issuer's grace window. */
export const RECENT_RESULT_MS = 30_000;

export class RefreshCoordinator<T> {
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly recent = new Map<string, { at: number; result: T }>();

  constructor(private readonly recentMs: number = RECENT_RESULT_MS) {}

  async run(refreshToken: string, refresh: () => Promise<T>): Promise<T> {
    const key = await sha256Hex(refreshToken);
    this.sweep();

    const done = this.recent.get(key);
    if (done) return done.result;

    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = refresh()
        .then((result) => {
          this.recent.set(key, { at: Date.now(), result });
          return result;
        })
        .finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }

    return pending;
  }

  private sweep(): void {
    const cutoff = Date.now() - this.recentMs;
    for (const [key, entry] of this.recent) {
      if (entry.at < cutoff) this.recent.delete(key);
    }
  }
}
