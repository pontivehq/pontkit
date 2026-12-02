import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { calculateJwkThumbprint, compactDecrypt, decodeProtectedHeader } from "jose";
import { CliError } from "./errors";

/**
 * The encrypted handoff (spec 47 §5.3). The CLI always sends a public key and
 * gets the secrets back sealed to it, so they never travel in a body an
 * intermediary or a transcript could keep. The private key lives only in this
 * process's memory for the one call; it is never written anywhere.
 */

export interface PublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

export interface EphemeralKey {
  publicJwk: PublicJwk;
  privateKey: KeyObject;
  /** RFC 7638 thumbprint of `publicJwk`; the JWE's `kid`. */
  thumbprint: string;
}

/** The secrets in `encrypted_secrets`. `client_secret` only for a `web` app. */
export interface ProvisionedSecrets {
  client_secret?: string;
  secret_key: string;
  claim_token: string;
}

export async function ephemeralKey(): Promise<EphemeralKey> {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicJwk: PublicJwk = { kty: "EC", crv: "P-256", x: String(jwk.x), y: String(jwk.y) };

  return { publicJwk, privateKey, thumbprint: await calculateJwkThumbprint(publicJwk, "sha256") };
}

function invalid(message: string): CliError {
  return new CliError("invalid_encrypted_secrets", message);
}

/**
 * Opens `encrypted_secrets`: a compact JWE, `alg` ECDH-ES (direct key
 * agreement, no key wrap), `enc` A256GCM, `kid` our key's thumbprint. Anything
 * else is refused rather than tried.
 */
export async function decryptSecrets(jwe: string, key: EphemeralKey): Promise<ProvisionedSecrets> {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(jwe);
  } catch {
    throw invalid("Pontive answered encrypted_secrets that is not a compact JWE.");
  }

  if (header.alg !== "ECDH-ES" || header.enc !== "A256GCM") {
    throw invalid(`encrypted_secrets uses ${String(header.alg)}/${String(header.enc)}; expected ECDH-ES/A256GCM.`);
  }
  if (header.kid !== undefined && header.kid !== key.thumbprint) {
    throw invalid("encrypted_secrets was sealed to another key.");
  }

  let plaintext: Uint8Array;
  try {
    ({ plaintext } = await compactDecrypt(jwe, key.privateKey, {
      keyManagementAlgorithms: ["ECDH-ES"],
      contentEncryptionAlgorithms: ["A256GCM"],
    }));
  } catch {
    throw invalid("encrypted_secrets could not be decrypted.");
  }

  let secrets: unknown;
  try {
    secrets = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw invalid("encrypted_secrets does not hold a JSON object.");
  }

  const s = secrets as Record<string, unknown>;
  if (typeof s !== "object" || s === null || typeof s.secret_key !== "string" || typeof s.claim_token !== "string") {
    throw invalid("encrypted_secrets is missing secret_key or claim_token.");
  }
  if (s.client_secret !== undefined && s.client_secret !== null && typeof s.client_secret !== "string") {
    throw invalid("encrypted_secrets carries a client_secret that is not a string.");
  }

  return {
    secret_key: s.secret_key,
    claim_token: s.claim_token,
    ...(typeof s.client_secret === "string" ? { client_secret: s.client_secret } : {}),
  };
}
