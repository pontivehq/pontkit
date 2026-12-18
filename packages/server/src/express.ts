import type { ServerAuth, Session } from "./server-auth";

/**
 * Express 5 (and plain Node `http`) middleware for both of the server SDK's
 * jobs, from `@pontive/server/express` (pontive-spec 61 §1). Typed
 * structurally, so neither Express nor its types are a dependency.
 *
 * Job 1, signing users in to a server-rendered app:
 *
 * ```js
 * import express from "express";
 * import { createServerAuth } from "@pontive/server";
 * import { getSession, pontiveRoutes, pontiveSession, requireSession } from "@pontive/server/express";
 *
 * const pontive = createServerAuth(); // the PONTIVE_* variables
 * const app = express();
 * app.use(pontiveRoutes(pontive));  // /api/auth/login, /callback, /logout …, before any body parser
 * app.use(pontiveSession(pontive)); // refreshes the session ahead of your routes
 *
 * app.get("/", (req, res) => {
 *   const session = getSession(req); // the session, or null
 * });
 * app.get("/account", requireSession(), handler); // signed in only
 * ```
 *
 * Job 2, protecting the app's API: `requireBearer` and the rest of
 * `@pontive/server/resource-server/express`, exported here too.
 */

/** The part of an Express or Node request these read. */
export interface SessionRequestLike {
  method?: string;
  url?: string;
  /** Express's full path, when the middleware is mounted under a prefix. */
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Set by a body parser that ran first: the body, already read. */
  body?: unknown;
  /** Node's socket: a TLS one is `encrypted`. */
  socket?: object;
  /** Node's stream state: true once the body has been read. */
  readableEnded?: boolean;
  /** Node's request is a stream of the body's chunks. */
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

/** The part of an Express or Node response these write. */
export interface SessionResponseLike {
  statusCode: number;
  setHeader(name: string, value: string | string[]): unknown;
  getHeader?(name: string): unknown;
  end(body?: string | Uint8Array): unknown;
}

export type NextFunction = (err?: unknown) => void;

/** Where `pontiveSession` leaves the session on the request. A symbol: Express's `req.session` is express-session's. */
const SESSION = Symbol.for("@pontive/server/express.session");

type WithSession = { [SESSION]?: Session | null };

/** The request as the SDK reads it: its URL on the host it was sent to, its headers and, when asked for, its body. */
function toRequest(req: SessionRequestLike, withBody: boolean): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, v);
  }

  // The SDK takes the public origin from Host and X-Forwarded-* (or its baseUrl).
  const host = headers.get("host") ?? "localhost";
  const tls = (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const url = new URL(req.originalUrl ?? req.url ?? "/", `${tls ? "https" : "http"}://${host}`);
  const method = (req.method ?? "GET").toUpperCase();
  if (!withBody || method === "GET" || method === "HEAD") return new Request(url, { method, headers });

  return new Request(url, { method, headers, ...bodyOf(req, headers) } as RequestInit);
}

/**
 * The body: read from the request only when the SDK reads it, so a request
 * that is not the SDK's reaches the app's own body parser untouched; or,
 * after a body parser that ran first, rebuilt from what it made of it (JSON,
 * a form, text or bytes).
 */
function bodyOf(req: SessionRequestLike, headers: Headers): RequestInit & { duplex?: "half" } {
  const chunks = req[Symbol.asyncIterator];
  if (!req.readableEnded && typeof chunks === "function") {
    return { body: lazyStream(() => chunks.call(req)), duplex: "half" };
  }

  const parsed = req.body;
  if (parsed === undefined || parsed === null) return {};
  // The length was the original body's.
  headers.delete("content-length");
  if (typeof parsed === "string" || parsed instanceof Uint8Array) return { body: parsed as BodyInit };
  if ((headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
    return { body: new URLSearchParams(parsed as Record<string, string>).toString() };
  }
  return { body: JSON.stringify(parsed) };
}

/**
 * A stream that starts reading only at the first read: with a high-water mark
 * of 0 nothing is pulled ahead, and the request's own iterator is made then.
 */
function lazyStream(open: () => AsyncIterator<unknown>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let iterator: AsyncIterator<unknown> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        iterator ??= open();
        const { value, done } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(typeof value === "string" ? encoder.encode(value) : (value as Uint8Array));
      },
      async cancel(reason) {
        await iterator?.return?.(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

async function send(response: Response, res: SessionResponseLike): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  appendCookies(res, response.headers.getSetCookie());
  res.end(new Uint8Array(await response.arrayBuffer()));
}

/** Adds `Set-Cookie` values to whatever the response already sets. */
function appendCookies(res: SessionResponseLike, cookies: string[]): void {
  if (cookies.length === 0) return;
  const existing = res.getHeader?.("set-cookie");
  const before = Array.isArray(existing) ? existing.map(String) : existing === undefined ? [] : [String(existing)];
  res.setHeader("set-cookie", [...before, ...cookies]);
}

/**
 * Answers the SDK's routes under `basePath` (`/api/auth`): `/login`,
 * `/callback`, `/logout`, `/switch-organization`, and with a client secret
 * the widgets' routes. Anything else goes on. Mount it before any body
 * parser, which would read the widgets' request bodies first (one that has
 * is handled, rebuilt from what it parsed).
 */
export function pontiveRoutes(auth: ServerAuth) {
  return (req: SessionRequestLike, res: SessionResponseLike, next: NextFunction): void => {
    auth.handle(toRequest(req, true)).then((response) => (response ? send(response, res) : next()), next);
  };
}

/**
 * Refreshes the session ahead of the app's routes, sets the new cookie on
 * the response, and hands the refreshed cookie on to this request, so
 * `getSession(req)` and anything reading the cookie see the current token.
 */
export function pontiveSession(auth: ServerAuth) {
  return (req: SessionRequestLike, res: SessionResponseLike, next: NextFunction): void => {
    auth.refresh(toRequest(req, false)).then((outcome) => {
      appendCookies(res, outcome.setCookies);
      if (outcome.cookieHeader) req.headers.cookie = outcome.cookieHeader;
      else delete req.headers.cookie;
      (req as WithSession)[SESSION] = outcome.session;
      next();
    }, next);
  };
}

/** The session `pontiveSession` read for this request, or null: signed out, or `pontiveSession` not mounted ahead. */
export function getSession(req: SessionRequestLike): Session | null {
  return (req as WithSession)[SESSION] ?? null;
}

export interface RequireSessionOptions {
  /** Where a signed-out page navigation goes, with `returnTo` the page. Default `/api/auth/login`. */
  loginPath?: string;
}

/**
 * Lets a signed-in request through. A signed-out page navigation is sent to
 * sign in and back to the page; anything else (a fetch, a form post) gets a
 * `401`. Mount `pontiveSession` ahead of it.
 */
export function requireSession(options: RequireSessionOptions = {}) {
  const loginPath = options.loginPath ?? "/api/auth/login";
  return (req: SessionRequestLike, res: SessionResponseLike, next: NextFunction): void => {
    if (getSession(req)) return next();

    if (isPageNavigation(req)) {
      const returnTo = req.originalUrl ?? req.url ?? "/";
      res.statusCode = 302;
      res.setHeader("location", `${loginPath}?${new URLSearchParams({ returnTo })}`);
      res.setHeader("cache-control", "no-store");
      res.end();
      return;
    }

    res.statusCode = 401;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({ error: "unauthenticated", message: "Sign in to continue." }));
  };
}

/** A browser loading a page: the one request a redirect to sign in serves. */
function isPageNavigation(req: SessionRequestLike): boolean {
  if ((req.method ?? "GET").toUpperCase() !== "GET") return false;
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const mode = header("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (header("accept") ?? "").includes("text/html");
}

// Job 2: the resource server's adapters, beside job 1's.
export {
  requireBearer,
  requirePermission,
  requireToolScopes,
  requireAndConsume,
  requireAndHold,
  requestCall,
  wellKnown,
} from "./resource-server-express";
export type { NodeRequestLike, NodeResponseLike } from "./resource-server-express";
