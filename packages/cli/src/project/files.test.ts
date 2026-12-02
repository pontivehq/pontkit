import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { KEYLESS_LOCK, ensureGitignore, readEnvLocal, readKeyless, withLock, writeEnv } from "./files";

/**
 * The CLI's layer over @pontive/pontkit-server/keyless, whose own suite covers
 * the shared file handling. Here: --reset's rewrite, and errors as CliErrors.
 */

describe("writeEnv", () => {
  it("appends, and never overwrites a line already there", async () => {
    const dir = tempProject({ ".env.local": "FOO=1\nPONTIVE_ISSUER=https://mine.example\n" });
    const result = await writeEnv(dir, { PONTIVE_ISSUER: "https://new.example", PONTIVE_CLIENT_ID: "app_1" });
    expect(result).toEqual({ added: ["PONTIVE_CLIENT_ID"], kept: ["PONTIVE_ISSUER"], replaced: [] });
    const text = readFileSync(join(dir, ".env.local"), "utf8");
    expect(text).toContain("FOO=1\nPONTIVE_ISSUER=https://mine.example\n");
    expect(text).toContain("PONTIVE_CLIENT_ID=app_1\n");
    expect(text).not.toContain("new.example");
  });

  it("replaces only what it is told to (init --reset)", async () => {
    const dir = tempProject({ ".env.local": "OTHER=x\nexport PONTIVE_ISSUER=old\nPONTIVE_SESSION_SECRET=keep\n" });
    const result = await writeEnv(dir, { PONTIVE_ISSUER: "new", PONTIVE_SESSION_SECRET: "other" }, { replace: new Set(["PONTIVE_ISSUER"]) });
    expect(result).toEqual({ added: [], kept: ["PONTIVE_SESSION_SECRET"], replaced: ["PONTIVE_ISSUER"] });
    expect(await readEnvLocal(dir)).toEqual(new Map([["OTHER", "x"], ["PONTIVE_SESSION_SECRET", "keep"], ["PONTIVE_ISSUER", "new"]]));
  });

  it("is owner-only when it creates the file", async () => {
    const dir = tempProject();
    await writeEnv(dir, { PONTIVE_SECRET_KEY: "s" });
    if (process.platform !== "win32") expect(statSync(join(dir, ".env.local")).mode & 0o777).toBe(0o600);
  });
});

describe("the shared .gitignore handling", () => {
  it("adds an agent's MCP config once", async () => {
    const dir = tempProject({ ".gitignore": "node_modules\n" });
    expect(await ensureGitignore(dir, [".cursor/mcp.json"])).toEqual([".cursor/mcp.json"]);
    expect(await ensureGitignore(dir, [".cursor/mcp.json"])).toEqual([]);
  });
});

describe("readKeyless", () => {
  it("is null when absent and a CliError when malformed", async () => {
    expect(await readKeyless(tempProject())).toBeNull();
    await expect(readKeyless(tempProject({ ".pontive/keyless.json": "{" }))).rejects.toMatchObject({ code: "invalid_keyless_file", message: ".pontive/keyless.json is not valid JSON." });
    await expect(readKeyless(tempProject({ ".pontive/keyless.json": "{}" }))).rejects.toMatchObject({ code: "invalid_keyless_file" });
  });
});

describe("withLock", () => {
  it("holds pontkit-server's lock while the work runs and releases it after, even on failure", async () => {
    const dir = tempProject();
    await withLock(dir, async () => {
      expect(existsSync(join(dir, KEYLESS_LOCK))).toBe(true);
    });
    expect(existsSync(join(dir, KEYLESS_LOCK))).toBe(false);
    await expect(withLock(dir, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(existsSync(join(dir, KEYLESS_LOCK))).toBe(false);
  });

  it("reports a live holder as keyless_locked", async () => {
    const dir = tempProject({ ".pontive/keyless.lock": "{}" });
    await expect(withLock(dir, async () => 1, { timeoutMs: 50, pollMs: 10 })).rejects.toMatchObject({ code: "keyless_locked" });
  });

  it("takes over a crashed holder's stale lock", async () => {
    const dir = tempProject({ ".pontive/keyless.lock": "{}" });
    await expect(withLock(dir, async () => 1, { staleMs: -1 })).resolves.toBe(1);
  });
});
