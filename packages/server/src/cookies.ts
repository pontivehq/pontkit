/**
 * Cookie reading and writing, on plain header strings so it runs anywhere a
 * Web `Request`/`Response` does.
 *
 * A sealed session outgrows one cookie (browsers cap each at about 4 KB, and an
 * access token, a refresh token and a user fit in about 3–5), so it is split
 * across numbered chunks: `name`, `name.1`, `name.2`, … and joined on read.
 */

/** Characters per chunk, leaving room under the ~4096-byte cap for the name and attributes. */
export const CHUNK_SIZE = 3500;
/** Upper bound on chunks probed when reading or clearing. */
export const MAX_CHUNKS = 16;

export interface CookieAttributes {
  /** Seconds; 0 deletes the cookie. */
  maxAge: number;
  secure: boolean;
  /**
   * `Lax` unless said otherwise. `None` is for a page inside an app builder's
   * preview iframe, where the browser withholds a Lax cookie from every
   * request (`ServerAuthConfig.iframeSafe`); it is always `Secure`.
   */
  sameSite?: "Lax" | "None";
  /** `false` for a cookie the page's script reads (the prepared start, pontive-spec 52 §14.3). Default `true`. */
  httpOnly?: boolean;
  /**
   * The cookie's `Path`. Default `/`. A widget token's cookie is on the SDK's
   * `basePath`, so page requests do not carry it (pontive-spec 52 §15.3 item 2).
   * Never for a `__Host-` name, which browsers keep only with `Path=/`.
   */
  path?: string;
}

/** Parses a `Cookie` request header into name → value. */
export function parseCookies(header: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;

    const name = part.slice(0, eq).trim();
    if (!name || out.has(name)) continue;

    out.set(name, part.slice(eq + 1).trim());
  }

  return out;
}

/** Serialises a `Cookie` request header from name → value. */
export function formatCookieHeader(cookies: Map<string, string>): string {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * A `Set-Cookie` value. HttpOnly unless `attrs` say otherwise, host-only,
 * `Path=/` unless `attrs` name another, and
 * `SameSite=Lax` unless `attrs` say `None`: Lax is what lets the cookie ride
 * the top-level redirect back from the sign-in page, and nothing here is ever
 * for script. `SameSite=None` is always `Secure`, as browsers require.
 *
 * Never `Partitioned`: a preview signs in through a popup, a top-level window
 * whose cookies are keyed to the app's own site, and a partitioned cookie
 * written there would be invisible to the same app framed under the
 * builder's site.
 */
export function serializeCookie(name: string, value: string, attrs: CookieAttributes): string {
  const sameSite = attrs.sameSite ?? "Lax";
  const parts = [
    `${name}=${value}`,
    `Path=${attrs.path ?? "/"}`,
    ...(attrs.httpOnly === false ? [] : ["HttpOnly"]),
    `SameSite=${sameSite}`,
    `Max-Age=${attrs.maxAge}`,
  ];
  if (attrs.secure || sameSite === "None") parts.push("Secure");

  return parts.join("; ");
}

export function chunkName(name: string, index: number): string {
  return index === 0 ? name : `${name}.${index}`;
}

/** Joins a chunked value, or null when its first chunk is absent. */
export function readChunked(cookies: Map<string, string>, name: string): string | null {
  const first = cookies.get(name);
  if (first === undefined) return null;

  let value = first;
  for (let i = 1; i < MAX_CHUNKS; i++) {
    const part = cookies.get(chunkName(name, i));
    if (part === undefined) break;
    value += part;
  }

  return value;
}

/**
 * The `Set-Cookie` values that store `value` in chunks, and delete any chunk
 * the request carried beyond what it now needs. Also updates `cookies` in
 * place, so a caller can forward the new state on the same request.
 */
export function writeChunked(
  cookies: Map<string, string>,
  name: string,
  value: string,
  attrs: CookieAttributes,
): string[] {
  const out: string[] = [];
  const count = Math.max(1, Math.ceil(value.length / CHUNK_SIZE));

  for (let i = 0; i < count; i++) {
    const chunk = value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    cookies.set(chunkName(name, i), chunk);
    out.push(serializeCookie(chunkName(name, i), chunk, attrs));
  }

  for (let i = count; i < MAX_CHUNKS; i++) {
    const stale = chunkName(name, i);
    if (!cookies.has(stale)) break;
    cookies.delete(stale);
    out.push(serializeCookie(stale, "", { ...attrs, maxAge: 0 }));
  }

  return out;
}

/** The `Set-Cookie` values that delete every chunk the request carried. */
export function clearChunked(
  cookies: Map<string, string>,
  name: string,
  attrs: Omit<CookieAttributes, "maxAge">,
): string[] {
  const out: string[] = [];

  for (let i = 0; i < MAX_CHUNKS; i++) {
    const chunk = chunkName(name, i);
    if (!cookies.has(chunk)) {
      if (i > 0) break;
      continue;
    }
    cookies.delete(chunk);
    out.push(serializeCookie(chunk, "", { ...attrs, maxAge: 0 }));
  }

  return out;
}
