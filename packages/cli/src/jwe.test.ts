import { describe, expect, it } from "vitest";
import { CompactEncrypt, generateKeyPair, exportJWK, importJWK } from "jose";
import { decryptSecrets, ephemeralKey } from "./jwe";
import { SECRETS, sealTo } from "./testing";

describe("the encrypted handoff", () => {
  it("sends a public P-256 JWK with no private part", async () => {
    const key = await ephemeralKey();
    expect(key.publicJwk).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String) });
    expect(key.publicJwk).not.toHaveProperty("d");
    expect(key.thumbprint).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("opens secrets sealed with ECDH-ES and A256GCM to its key", async () => {
    const key = await ephemeralKey();
    const jwe = await sealTo(key.publicJwk, SECRETS);
    await expect(decryptSecrets(jwe, key)).resolves.toEqual(SECRETS);
  });

  it("omits client_secret when the plaintext has none (spa and native apps)", async () => {
    const key = await ephemeralKey();
    const { client_secret: _, ...rest } = SECRETS;
    await expect(decryptSecrets(await sealTo(key.publicJwk, rest), key)).resolves.toEqual(rest);
  });

  it("refuses another algorithm", async () => {
    const key = await ephemeralKey();
    const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(SECRETS)))
      .setProtectedHeader({ alg: "ECDH-ES+A256KW", enc: "A256GCM" })
      .encrypt(await importJWK(key.publicJwk, "ECDH-ES+A256KW"));
    await expect(decryptSecrets(jwe, key)).rejects.toMatchObject({ code: "invalid_encrypted_secrets" });
  });

  it("refuses secrets sealed to another key", async () => {
    const key = await ephemeralKey();
    const other = await generateKeyPair("ECDH-ES", { crv: "P-256" });
    const jwe = await sealTo(await exportJWK(other.publicKey), SECRETS);
    await expect(decryptSecrets(jwe, key)).rejects.toMatchObject({ code: "invalid_encrypted_secrets" });
  });

  it("refuses a plaintext without the claim token", async () => {
    const key = await ephemeralKey();
    const jwe = await sealTo(key.publicJwk, { secret_key: "x" });
    await expect(decryptSecrets(jwe, key)).rejects.toMatchObject({ code: "invalid_encrypted_secrets" });
  });
});
