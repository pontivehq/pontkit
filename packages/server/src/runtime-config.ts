/**
 * The instance's runtime config, read by the server for the page
 * (pontive-spec 52 §14.5, C1).
 *
 * The page's widgets need the auth server's `GET /v1/frontend/runtime-config`
 * before anything else: which pontkit-core release to load, and the instance's
 * branding and settings. Read by the browser, it is a round trip before the
 * kit's own fetches can start. Read here and given to the page with
 * `providerProps()`, the page names the kit's files in its head and asks for
 * nothing first.
 *
 * The answer is the instance's, the same for every user, so one copy is kept
 * per process, as the auth server's `Cache-Control` allows (`max-age`, then
 * `stale-while-revalidate`, while a fresh one is read in the background). One
 * read at a time. A page waits for a read only when there is no copy at all,
 * and not long: past `PAGE_WAIT_MS` it renders without one, the browser asks
 * as before, and the read carries on for the pages after it. A read that fails
 * is not reported: the page works as it did without one.
 */

/** What `providerProps()` gives the page: the body as sent, and the URL it answers for on the page. */
export interface PageRuntimeConfig {
  /** `{domain}/v1/frontend/runtime-config`: where the page's provider would read it. */
  url: string;
  body: Record<string, unknown>;
}

export const RUNTIME_CONFIG_PATH = "/v1/frontend/runtime-config";

/** How long a page waits for a read when there is no copy yet. */
export const PAGE_WAIT_MS = 150;

/** How long a read may take before it counts as failed. */
export const READ_TIMEOUT_MS = 2000;

/** How long after a failed read pages don't wait for the next: they render at once, as the browser would ask anyway. */
export const AFTER_FAILURE_MS = 10_000;

/** The longest the server's word is taken for: an answer is kept fresh at most this long, and served stale at most that long again. */
const MAX_FRESH_S = 300;
const MAX_STALE_S = 3600;

/** A body bigger than this is not put in the page: it is the instance's settings, about a kilobyte. */
export const MAX_BODY_BYTES = 16 * 1024;

export interface RuntimeConfigCacheOptions {
  /** `{issuer}/v1/frontend/runtime-config`. */
  url: string;
  fetch: typeof fetch;
  /** For tests. */
  now?: () => number;
}

export interface RuntimeConfigCache {
  /**
   * The runtime config for a page: a copy still usable now, else a read's
   * answer if it comes within `waitMs`, else undefined. Never rejects.
   */
  forPage(waitMs?: number): Promise<Record<string, unknown> | undefined>;
}

interface Entry {
  body: Record<string, unknown>;
  freshUntil: number;
  staleUntil: number;
}

/** `max-age` and `stale-while-revalidate`, in seconds and capped; 0 for a directive that says not to keep it. */
export function cacheLifetime(header: string | null): { fresh: number; stale: number } {
  const directives = new Map<string, string>();
  for (const part of (header ?? "").split(",")) {
    const [name, value = ""] = part.trim().toLowerCase().split("=");
    if (name) directives.set(name, value.trim());
  }
  if (directives.has("no-store") || directives.has("no-cache") || directives.has("private")) return { fresh: 0, stale: 0 };

  const seconds = (name: string, max: number) => {
    const value = Number(directives.get(name));
    return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), max) : 0;
  };

  return { fresh: seconds("max-age", MAX_FRESH_S), stale: seconds("stale-while-revalidate", MAX_STALE_S) };
}

export function createRuntimeConfigCache(options: RuntimeConfigCacheOptions): RuntimeConfigCache {
  const now = options.now ?? Date.now;
  let entry: Entry | null = null;
  let reading: Promise<Record<string, unknown> | undefined> | null = null;
  let failedAt = Number.NEGATIVE_INFINITY;

  async function readOnce(): Promise<Record<string, unknown> | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
    try {
      const response = await options.fetch(options.url, { headers: { accept: "application/json" }, signal: controller.signal });
      if (!response.ok) throw new Error(`the auth server answered ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_BODY_BYTES) throw new Error(`the runtime config is over ${MAX_BODY_BYTES} bytes`);
      const body: unknown = JSON.parse(text);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("the runtime config is not a JSON object");

      const { fresh, stale } = cacheLifetime(response.headers.get("cache-control"));
      const at = now();
      entry = { body: body as Record<string, unknown>, freshUntil: at + fresh * 1000, staleUntil: at + (fresh + stale) * 1000 };
      return entry.body;
    } catch {
      failedAt = now();
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The read in flight, or a new one: never two at once. */
  function read(): Promise<Record<string, unknown> | undefined> {
    if (!reading) reading = readOnce().finally(() => (reading = null));
    return reading;
  }

  return {
    async forPage(waitMs = PAGE_WAIT_MS) {
      const at = now();
      if (entry && at < entry.freshUntil) return entry.body;
      if (entry && at < entry.staleUntil) {
        void read();
        return entry.body;
      }

      const pending = read();
      // A server that just failed is not waited for: the page renders at once.
      if (at - failedAt < AFTER_FAILURE_MS) return undefined;

      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), waitMs)));
      try {
        return await Promise.race([pending, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
