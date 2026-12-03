import { clientCredentialsToken } from "../oidc";
import { PontiveAPIError, PontiveConnectionError } from "./errors";

/** The host an operation is served on: api.{region}, authz.{region}, ingest.{region}, or the instance's auth domain (`/v1/me`). */
export type Host = "api" | "authz" | "ingest" | "auth";

/** One call, as a generated method describes it. */
export interface APIRequest {
  host: Host;
  method: string;
  path: string;
  query?: object;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  /** The operation takes `X-Idempotency-Key`. */
  idempotent?: boolean;
  /** The result is a file, not JSON. */
  binary?: boolean;
}

/** Options for one call. */
export interface RequestOptions {
  /**
   * The call's `X-Idempotency-Key`. Operations that take one get a random key
   * by default, the same across the call's retries; set your own to make a
   * call safe to repeat across processes.
   */
  idempotencyKey?: string;
  /** Extra headers. */
  headers?: Record<string, string>;
  /** How many times the call is retried; `0` turns retries off. */
  maxRetries?: number;
  /** Milliseconds each attempt may take. */
  timeout?: number;
  /** Aborts the call. */
  signal?: AbortSignal;
}

export interface CoreConfig {
  hosts: Record<Host, string>;
  token: () => Promise<string>;
  /** Drops a cached token the API refused; true when a new one can be had. */
  invalidate: () => boolean;
  instanceId?: string;
  maxRetries: number;
  timeout: number;
  fetch: typeof fetch;
  /** Tests replace the waits between retries. */
  sleep?: (ms: number) => Promise<void>;
}

declare const __PONTIVE_SERVER_VERSION__: string;
const VERSION: string = typeof __PONTIVE_SERVER_VERSION__ === "string" ? __PONTIVE_SERVER_VERSION__ : "0.0.0";

const MAX_RETRY_WAIT_MS = 60_000;

/** The request engine every generated method calls. */
export class Core {
  constructor(private readonly config: CoreConfig) {}

  request<T>(req: APIRequest, options?: RequestOptions): APIPromise<T> {
    return new APIPromise(this.send<T>(req, options));
  }

  page<Item, Body>(kind: "page" | "cursor", req: APIRequest, options?: RequestOptions): PagePromise<Item, Body> {
    const load = (query: object | undefined): Promise<{ data: Page<Item, Body>; response: Response }> =>
      this.send<Body>({ ...req, query }, options).then(({ data, response }) => ({
        data: new Page<Item, Body>(kind, data, query, (next) => new PagePromise(load(next))),
        response,
      }));
    return new PagePromise(load(req.query));
  }

  private async send<T>(req: APIRequest, options: RequestOptions = {}): Promise<{ data: T; response: Response }> {
    const { config } = this;
    const retries = options.maxRetries ?? config.maxRetries;
    const idempotencyKey = options.idempotencyKey ?? (req.idempotent ? crypto.randomUUID() : undefined);
    // Safe to repeat: the method is, or an idempotency key makes the API answer a repeat from its record.
    const repeatable = req.method !== "POST" || idempotencyKey !== undefined;
    const host = config.hosts[req.host];
    if (!host) {
      throw new Error(
        req.host === "auth"
          ? "pontive: pontive.me is served on the instance's auth domain: pass issuer or set PONTIVE_ISSUER"
          : "pontive: no region: pass region or managementUrl",
      );
    }
    const url = host + req.path + queryString(req.query);
    const body = req.body === undefined ? undefined : JSON.stringify(req.body);
    const sleep = config.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    let reauthed = false;
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers ?? {})) if (v !== undefined && v !== "") headers.set(k, v);
      for (const [k, v] of Object.entries(options.headers ?? {})) headers.set(k, v);
      headers.set("authorization", `Bearer ${await config.token()}`);
      headers.set("accept", req.binary ? "*/*" : "application/json");
      headers.set("user-agent", `pontive-typescript/${VERSION}`);
      if (body !== undefined) headers.set("content-type", "application/json");
      if (idempotencyKey) headers.set("x-idempotency-key", idempotencyKey);
      if (config.instanceId) headers.set("x-pontive-instance-id", config.instanceId);

      const timeout = AbortSignal.timeout(options.timeout ?? config.timeout);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await config.fetch(url, { method: req.method, headers, body, signal });
      } catch (err) {
        if (options.signal?.aborted || !repeatable || attempt >= retries) {
          throw new PontiveConnectionError(`pontive: ${req.method} ${req.path}: ${(err as Error).message}`, { cause: err });
        }
        await sleep(backoff(attempt));
        continue;
      }

      if (res.ok) return { data: (await decode(res, req.binary)) as T, response: res };
      if (res.status === 401 && !reauthed && config.invalidate()) {
        // A cached client-credentials token the API no longer accepts: exchange again, once.
        reauthed = true;
        attempt--;
        continue;
      }
      const errBody = await readBody(res);
      if (attempt < retries && retryable(res.status, repeatable)) {
        await sleep(backoff(attempt, res.headers));
        continue;
      }
      throw PontiveAPIError.from(res.status, res.headers, errBody);
    }
  }
}

function queryString(query: object | undefined): string {
  if (!query) return "";
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const item of v) q.append(k, String(item));
    else q.append(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function decode(res: Response, binary?: boolean): Promise<unknown> {
  if (binary) return new Uint8Array(await res.arrayBuffer());
  const text = await res.text();
  if (res.status === 204 || text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new PontiveConnectionError(`pontive: the ${res.status} response is not JSON`);
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A 429 was not executed, so it is always retried; a 408 or 5xx only when the call is safe to repeat. */
function retryable(status: number, repeatable: boolean): boolean {
  if (status === 429) return true;
  return repeatable && [408, 500, 502, 503, 504].includes(status);
}

/** Honours Retry-After (seconds or an HTTP date, at most a minute), else 0.5s doubling, at most 8s, with jitter. */
export function backoff(attempt: number, headers?: Headers): number {
  const ra = headers?.get("retry-after")?.trim();
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_WAIT_MS);
    const at = Date.parse(ra);
    if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_WAIT_MS);
  }
  const base = Math.min(500 * 2 ** attempt, 8000);
  return base * (0.75 + Math.random() * 0.5);
}

/**
 * The result of a call: await it for the decoded body, or call
 * `withResponse()` for the body and the `Response`, to read a header such as
 * the `ETag` an `If-Match` update needs.
 */
export class APIPromise<T> implements PromiseLike<T> {
  constructor(private readonly result: Promise<{ data: T; response: Response }>) {
    // A rejection nobody awaits is the caller's to handle, not an unhandled one of ours.
    result.catch(() => {});
  }

  /** The decoded body and the HTTP response. */
  withResponse(): Promise<{ data: T; response: Response }> {
    return this.result;
  }

  then<A = T, B = never>(
    onfulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.result.then((r) => r.data).then(onfulfilled, onrejected);
  }

  catch<B = never>(onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<T | B> {
    return this.then(undefined, onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.then().finally(onfinally);
  }
}

/** A page of a list, and the way to the next one. */
export class Page<Item, Body> implements AsyncIterable<Item> {
  /** This page's items. */
  readonly data: Item[];

  constructor(
    private readonly kind: "page" | "cursor",
    /** The response body as the API sent it, with its pagination. */
    readonly body: Body,
    private readonly query: object | undefined,
    private readonly load: (query: object) => PagePromise<Item, Body>,
  ) {
    const data = (body as { data?: Item[] } | undefined)?.data;
    this.data = Array.isArray(data) ? data : [];
  }

  /** Whether there is a page after this one. */
  hasNextPage(): boolean {
    if (this.data.length === 0) return false;
    if (this.kind === "cursor") {
      const next = (this.body as { next_cursor?: string }).next_cursor;
      return !!next && next !== (this.query as { after?: string } | undefined)?.after;
    }
    const p = (this.body as { pagination?: { page?: number; total_pages?: number } }).pagination;
    return !!p && (p.page ?? 0) < (p.total_pages ?? 0);
  }

  /** The next page; call only when `hasNextPage()`. */
  nextPage(): PagePromise<Item, Body> {
    if (this.kind === "cursor") {
      return this.load({ ...this.query, after: (this.body as { next_cursor?: string }).next_cursor });
    }
    const p = (this.body as { pagination?: { page?: number } }).pagination;
    return this.load({ ...this.query, page: (p?.page ?? 1) + 1 });
  }

  /** Every item from this page on, fetching the next pages as it goes. */
  async *[Symbol.asyncIterator](): AsyncIterator<Item> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let page: Page<Item, Body> = this;
    for (;;) {
      yield* page.data;
      if (!page.hasNextPage()) return;
      page = await page.nextPage();
    }
  }
}

/**
 * A list call: await it for the first `Page`, or iterate it with
 * `for await (const item of …)` for every item across pages.
 */
export class PagePromise<Item, Body> extends APIPromise<Page<Item, Body>> implements AsyncIterable<Item> {
  async *[Symbol.asyncIterator](): AsyncIterator<Item> {
    yield* await this;
  }
}

/** A token for a credential: as it is, from the caller's function, or exchanged for client credentials. */
export function tokenSource(input: {
  token?: string | (() => string | Promise<string>);
  clientId?: string;
  clientSecret?: string;
  issuer?: string;
  audience: string;
  fetch: typeof fetch;
}): { token: () => Promise<string>; invalidate: () => boolean } {
  const { token } = input;
  if (typeof token === "string") return { token: async () => token, invalidate: () => false };
  if (typeof token === "function") return { token: async () => token(), invalidate: () => false };

  let cached: { value: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  return {
    token: async () => {
      if (cached && Date.now() < cached.until) return cached.value;
      pending ??= clientCredentialsToken(
        { issuer: input.issuer!, clientId: input.clientId!, clientSecret: input.clientSecret },
        input.fetch,
        { resource: input.audience },
      )
        .then((res) => {
          cached = { value: res.access_token, until: Date.now() + ((res.expires_in ?? 300) - 60) * 1000 };
          return res.access_token;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    invalidate: () => {
      cached = undefined;
      return true;
    },
  };
}
