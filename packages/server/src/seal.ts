import { EncryptJWT, jwtDecrypt } from "jose";

/**
 * Sealing: authenticated encryption (JWE, `dir` + A256GCM) of whatever the
 * server stores in a cookie. The browser holds ciphertext it can neither read
 * nor alter, which is what lets a refresh token live in a cookie at all.
 */

const keys = new Map<string, Promise<Uint8Array>>();

/** A 256-bit key derived from the configured secret, whatever its length. */
function keyFor(secret: string): Promise<Uint8Array> {
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(secret))
      .then((digest) => new Uint8Array(digest));
    keys.set(secret, key);
  }

  return key;
}

export async function seal(payload: Record<string, unknown>, secret: string, maxAgeSeconds: number): Promise<string> {
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt()
    .setExpirationTime(`${maxAgeSeconds}s`)
    .encrypt(await keyFor(secret));
}

/** The payload, or null when the value is not one this secret sealed, or has expired. */
export async function unseal<T>(value: string, secret: string): Promise<T | null> {
  try {
    const { payload } = await jwtDecrypt(value, await keyFor(secret));
    return payload as T;
  } catch {
    return null;
  }
}
