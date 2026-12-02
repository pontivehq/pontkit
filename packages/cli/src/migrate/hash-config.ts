/**
 * Firebase's project scrypt parameters for a migration source (spec 46 §11.2),
 * from `--hash-config <file>` and the flags `--salt-separator`, `--rounds`,
 * `--mem-cost`, with the signer key from the file or FIREBASE_SIGNER_KEY,
 * never a flag.
 *
 * The file is any of: the console's "Password hash parameters" text
 * (`hash_config { algorithm: SCRYPT, base64_signer_key: …, … }`), Identity
 * Toolkit's hashConfig JSON (`signerKey`, `saltSeparator`, `rounds`,
 * `memoryCost`), or the API's own (`signer_key`, `salt_separator`, `rounds`,
 * `mem_cost`).
 */
import { readFile } from "node:fs/promises";
import { CliError } from "../errors";
import type { FirebaseScryptConfig } from "./types";

const ALIASES: Record<string, keyof FirebaseScryptConfig> = {
  base64_signer_key: "signer_key",
  signer_key: "signer_key",
  signerkey: "signer_key",
  base64_salt_separator: "salt_separator",
  salt_separator: "salt_separator",
  saltseparator: "salt_separator",
  rounds: "rounds",
  mem_cost: "mem_cost",
  memorycost: "mem_cost",
  memcost: "mem_cost",
};

export function parseHashConfig(text: string): Partial<FirebaseScryptConfig> {
  const out: Partial<FirebaseScryptConfig> = {};
  const set = (rawKey: string, rawValue: unknown) => {
    const key = ALIASES[rawKey.toLowerCase()];
    if (!key) return;
    if (key === "rounds" || key === "mem_cost") out[key] = Number(rawValue);
    else out[key] = String(rawValue).trim();
  };

  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      throw new CliError("invalid_file", "The hash config file is not valid JSON.");
    }
    const inner = (json.firebase_scrypt ?? json.hashConfig ?? json.hash_config ?? json) as Record<string, unknown>;
    for (const [k, v] of Object.entries(inner)) set(k, v);
    return out;
  }

  // The console's text: `key: value,` lines.
  for (const match of trimmed.matchAll(/([A-Za-z0-9_]+)\s*:\s*([^,\n}]+)/g)) set(match[1], match[2]);
  return out;
}

export interface HashConfigInput {
  file?: string;
  saltSeparator?: string;
  rounds?: string;
  memCost?: string;
  env: Record<string, string | undefined>;
}

/** The parameters given, or undefined when none were. `complete` requires all four (create). */
export async function readHashConfig(input: HashConfigInput, complete: boolean): Promise<FirebaseScryptConfig | undefined> {
  const fromFile = input.file ? parseHashConfig(await readFile(input.file, "utf8")) : {};
  const config: Partial<FirebaseScryptConfig> = { ...fromFile };
  if (input.saltSeparator !== undefined) config.salt_separator = input.saltSeparator;
  if (input.rounds !== undefined) config.rounds = Number(input.rounds);
  if (input.memCost !== undefined) config.mem_cost = Number(input.memCost);
  const envKey = input.env.FIREBASE_SIGNER_KEY?.trim();
  if (envKey) config.signer_key = envKey;

  const given = Object.values(config).some((v) => v !== undefined);
  if (!given) return undefined;

  for (const key of ["rounds", "mem_cost"] as const) {
    const v = config[key];
    if (v !== undefined && (!Number.isInteger(v) || v < 1 || v > 16)) {
      throw new CliError("invalid_arguments", `Firebase ${key} must be an integer from 1 to 16.`);
    }
  }

  const missing = (["salt_separator", "rounds", "mem_cost"] as const).filter((k) => config[k] === undefined);
  if (complete && !config.signer_key) missing.unshift("signer_key" as never);
  if (missing.length > 0) {
    throw new CliError(
      "invalid_arguments",
      `Firebase hash parameters missing: ${missing.join(", ")}. Pass --hash-config <file> (the console's Password hash parameters), or --salt-separator, --rounds, --mem-cost with the signer key in FIREBASE_SIGNER_KEY.`,
    );
  }

  return config as FirebaseScryptConfig;
}
