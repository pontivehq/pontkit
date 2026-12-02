import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { LOCK_FILE, ensureGitignore, readEnvFile, readKeyless, sessionSecret, withKeylessLock, writeEnv, writeKeyless } from "./files";

describe(".env.local", () => {
  it("appends, and never overwrites a line already there", () => {
    const dir = tempProject({ ".env.local": "FOO=1\nPONTIVE_ISSUER=https://mine.example\n" });
    const result = writeEnv(dir, [
      ["PONTIVE_ISSUER", "https://new.example"],
      ["PONTIVE_CLIENT_ID", "app_1"],
    ]);
    expect(result).toEqual({ added: ["PONTIVE_CLIENT_ID"], kept: ["PONTIVE_ISSUER"], replaced: [] });
    const text = readFileSync(join(dir, ".env.local"), "utf8");
    expect(text).toContain("FOO=1\nPONTIVE_ISSUER=https://mine.example\n");
    expect(text).toContain("PONTIVE_CLIENT_ID=app_1\n");
    expect(text).not.toContain("new.example");
  });

  it("replaces only what it is told to (init --reset)", () => {
    const dir = tempProject({ ".env.local": "export PONTIVE_ISSUER=old\nPONTIVE_SESSION_SECRET=keep\n" });
    writeEnv(dir, [["PONTIVE_ISSUER", "new"], ["PONTIVE_SESSION_SECRET", "other"]], new Set(["PONTIVE_ISSUER"]));
    expect(readEnvFile(dir)).toEqual(new Map([["PONTIVE_ISSUER", "new"], ["PONTIVE_SESSION_SECRET", "keep"]]));
  });

  it("is owner-only when it creates the file", () => {
    const dir = tempProject();
    writeEnv(dir, [["PONTIVE_SECRET_KEY", "s"]]);
    if (process.platform !== "win32") expect(statSync(join(dir, ".env.local")).mode & 0o777).toBe(0o600);
  });

  it("reads quoted values and comments", () => {
    const dir = tempProject({ ".env.local": '# c\nA="x y"\nB=\'z\'\nC=v # note\n' });
    expect(readEnvFile(dir)).toEqual(new Map([["A", "x y"], ["B", "z"], ["C", "v"]]));
  });

  it("makes a session secret of 32 random bytes", () => {
    expect(sessionSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessionSecret()).not.toBe(sessionSecret());
  });
});

describe(".gitignore", () => {
  it("adds .env.local and .pontive/ once", () => {
    const dir = tempProject({ ".gitignore": "node_modules" });
    expect(ensureGitignore(dir, [".env.local", ".pontive/"])).toEqual([".env.local", ".pontive/"]);
    expect(ensureGitignore(dir, [".env.local", ".pontive/"])).toEqual([]);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toMatch(/^node_modules\n\n# Pontive.*\n\.env\.local\n\.pontive\/\n$/);
  });

  it("recognises patterns that already cover them", () => {
    const dir = tempProject({ ".gitignore": ".env*\n/.pontive\n.cursor/mcp.json\n" });
    expect(ensureGitignore(dir, [".env.local", ".pontive/", ".cursor/mcp.json"])).toEqual([]);
  });

  it("creates the file", () => {
    const dir = tempProject();
    ensureGitignore(dir, [".env.local"]);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".env.local\n");
  });
});

describe(".pontive/keyless.json", () => {
  const keyless = {
    instance_id: "inst_1",
    issuer: "https://x.auth.us.pontive.dev",
    app_id: "app_1",
    claim_token: "pontive_ct_x",
    expires_at: "2026-12-09T10:00:00Z",
    region: "us",
  };

  it("round-trips in the shared format, owner-only, with its own .gitignore", () => {
    const dir = tempProject();
    writeKeyless(dir, keyless);
    expect(readKeyless(dir)).toEqual(keyless);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, ".pontive/keyless.json"), "utf8")))).toEqual([
      "instance_id",
      "issuer",
      "app_id",
      "claim_token",
      "expires_at",
      "region",
    ]);
    expect(readFileSync(join(dir, ".pontive/.gitignore"), "utf8")).toBe("*\n");
    if (process.platform !== "win32") expect(statSync(join(dir, ".pontive/keyless.json")).mode & 0o777).toBe(0o600);
  });

  it("is null when absent and an error when malformed", () => {
    const dir = tempProject();
    expect(readKeyless(dir)).toBeNull();
    expect(() => readKeyless(tempProject({ ".pontive/keyless.json": "{" }))).toThrow(/not valid JSON/);
  });
});

describe("the keyless lock", () => {
  const sleep = async () => {};

  it("is held while the work runs and released after, even on failure", async () => {
    const dir = tempProject();
    await withKeylessLock(dir, { sleep }, async () => {
      expect(existsSync(join(dir, LOCK_FILE))).toBe(true);
    });
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
    await expect(withKeylessLock(dir, { sleep }, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });

  it("waits for a live holder and gives up", async () => {
    const dir = tempProject({ ".pontive/keyless.lock": "{}" });
    await expect(withKeylessLock(dir, { sleep, waitMs: 1000 }, async () => 1)).rejects.toMatchObject({ code: "keyless_locked" });
  });

  it("takes over a stale lock", async () => {
    const dir = tempProject({ ".pontive/keyless.lock": "{}" });
    await expect(withKeylessLock(dir, { sleep, staleMs: -1 }, async () => 1)).resolves.toBe(1);
  });
});
