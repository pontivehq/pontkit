/**
 * Test support: a temp project, a fake Pontive API that seals secrets the
 * way platform-management-api does, and a runner for main(). Not part of the
 * build: only test files import it.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CompactEncrypt, calculateJwkThumbprint, importJWK, type JWK } from "jose";
import type { Runtime } from "./command";
import { main } from "./main";
import type { Output } from "./output";

export function tempProject(files: Record<string, string | object> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "pontive-cli-"));
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return dir;
}

export const SECRETS = {
  client_secret: "test-client-secret-0123456789abcdef",
  secret_key: "pontive_sk_test_eu_Xq7Ltestkey0123456789",
  claim_token: "pontive_ct_testclaimtoken0123456789abcd",
};

export async function sealTo(jwk: JWK, plaintext: object): Promise<string> {
  const kid = await calculateJwkThumbprint(jwk, "sha256");
  return new CompactEncrypt(new TextEncoder().encode(JSON.stringify(plaintext)))
    .setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM", kid })
    .encrypt(await importJWK(jwk, "ECDH-ES"));
}

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: any;
}

export type Handler = (call: Call) => Promise<Response> | Response;

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export function errorBody(code: string, message = code) {
  return { error: { object: "error", type: "x", code, message } };
}

/** A fetch that records every call and answers from `handler`. */
export function fakeFetch(handler: Handler): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const call: Call = { method: init?.method ?? "GET", path: url.pathname, headers, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

/** platform-management-api's provisioning answer, sealed to the request's key. */
export async function provisioned(call: Call, overrides: Record<string, unknown> = {}): Promise<Response> {
  const web = (call.body?.app?.type ?? "web") === "web";
  const { client_secret, ...rest } = SECRETS;
  return json(201, {
    object: "unclaimed_instance",
    instance_id: "inst_01test",
    project_id: "proj_01test",
    name: call.body?.name ?? "Untitled app",
    region: call.body?.region ?? "eu",
    environment: "non_production",
    tenancy_mode: "b2c",
    issuer: "https://acme-notes-k3x9q2pa-dev.auth.eu.pontive.dev",
    app_id: "app_01test",
    secret_key_id: "key_01test",
    expires_at: "2026-12-09T10:00:00Z",
    encrypted_secrets: await sealTo(call.body.encryption_key, web ? { ...rest, client_secret } : rest),
    ...overrides,
  });
}

export interface RunOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  exec?: Runtime["exec"];
  openUrl?: Runtime["openUrl"];
  ask?: Runtime["ask"];
  interactive?: boolean;
  now?: () => Date;
  sleep?: Runtime["sleep"];
}

export async function runCli(cwd: string, argv: string[], options: RunOptions = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out: Output = {
    info: (m) => void stderr.push(m),
    warn: (m) => void stderr.push(m),
    result: (t) => void stdout.push(t),
  };
  let clock = (options.now ?? (() => new Date("2026-12-02T10:00:00Z")))().getTime();
  const runtime = (): Runtime => ({
    fetch: options.fetch ?? (async () => json(500, {})),
    exec: options.exec ?? (async () => 0),
    openUrl: options.openUrl ?? (async () => false),
    ask: options.ask ?? (async () => false),
    interactive: options.interactive ?? false,
    // Time passes only when the CLI sleeps.
    sleep: options.sleep ?? (async (ms) => void (clock += ms)),
    now: () => new Date(clock),
  });
  const code = await main({
    argv,
    env: options.env ?? { CLAUDECODE: "1" },
    cwd,
    out,
    runtime,
    signal: new AbortController().signal,
    version: "9.9.9",
  });
  const all = [...stdout, ...stderr].join("\n");
  return { code, stdout, stderr, all, result: stdout.length === 1 ? safeParse(stdout[0]) : undefined };
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Fails if any secret appears in the CLI's output. */
export function expectNoSecrets(text: string): void {
  for (const secret of Object.values(SECRETS)) {
    if (text.includes(secret)) throw new Error(`output contains a secret: ${secret.slice(0, 12)}…`);
  }
}
