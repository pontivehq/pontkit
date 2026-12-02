import { describe, expect, it } from "vitest";
import type { Runtime } from "./command";
import { main } from "./main";
import type { Output } from "./output";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out: Output = {
    info: (m) => void stderr.push(m),
    warn: (m) => void stderr.push(m),
    result: (t) => void stdout.push(t),
  };
  return { out, stdout, stderr };
}

const runtime = (): Runtime => ({
  fetch: async () => new Response(null, { status: 500 }),
  exec: async () => 0,
  openUrl: async () => false,
  ask: async () => false,
  interactive: false,
  sleep: async () => {},
  now: () => new Date("2026-12-02T10:00:00Z"),
});

function run(argv: string[], env: Record<string, string | undefined> = {}) {
  const io = capture();
  const done = main({ argv, env, cwd: process.cwd(), out: io.out, runtime, signal: new AbortController().signal, version: "1.2.3" });
  return done.then((code) => ({ code, ...io }));
}

describe("the router", () => {
  it("prints usage with no command", async () => {
    const { code, stdout } = await run([]);
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("Usage: pontive <command>");
  });

  it("answers an unknown command with exit 1 and, in agent mode, one JSON object", async () => {
    const { code, stdout } = await run(["nope"], { CLAUDECODE: "1" });
    expect(code).toBe(1);
    expect(stdout).toHaveLength(1);
    expect(JSON.parse(stdout[0])).toMatchObject({ ok: false, error: { code: "unknown_command" } });
  });

  it("prints the version", async () => {
    const { stdout } = await run(["--version"]);
    expect(stdout).toEqual(["1.2.3"]);
  });
});
