/**
 * The `pontive-users/v1` interchange format (spec 46 §17): NDJSON, one JSON
 * object per line.
 *
 *   {"format":"pontive-users/v1","source_type":"auth0","exported_at":"…"}   optional header, first line only
 *   {"kind":"user", …ImportUsers user object}                              one per user
 *   {"kind":"organization", …ImportOrganizations organization object}      one per organization, after the users
 *   {"kind":"summary","users":…,"organizations":…,"password_users_without_hash":…}   optional, last line
 *
 * The header and the summary are the CLI's own: the exporters write them and
 * `import` reads them, and a file written by hand may leave both out. Blank
 * lines are ignored. Nothing else is accepted, so a typo fails at its line
 * rather than reaching the API.
 */
import { createReadStream, createWriteStream, type WriteStream } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { CliError } from "../errors";
import type { ImportOrganization, ImportUser } from "./types";

export const FORMAT = "pontive-users/v1";

export interface Header {
  format: typeof FORMAT;
  source_type?: string;
  exported_at?: string;
}

/** What an export knew that the rows do not say. */
export interface Summary {
  users: number;
  organizations: number;
  /** Users who had a password the source did not export: they reset it by email at their first Pontive sign-in. */
  password_users_without_hash: number;
}

export type Line =
  | { kind: "header"; header: Header }
  | { kind: "user"; user: ImportUser }
  | { kind: "organization"; organization: ImportOrganization }
  | { kind: "summary"; summary: Summary };

/** Parses one line. `lineNumber` is 1-based, for the error. Never quotes the line: it may hold a hash. */
export function parseLine(text: string, lineNumber: number): Line | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw invalid(lineNumber, "is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(lineNumber, "is not a JSON object");

  const { kind, ...rest } = value as Record<string, unknown>;
  if (kind === undefined && "format" in rest) {
    if (lineNumber !== 1) throw invalid(lineNumber, "is a header, which may only be the first line");
    if (rest.format !== FORMAT) throw invalid(lineNumber, `names format ${JSON.stringify(rest.format)}; this CLI reads ${FORMAT}`);
    return { kind: "header", header: rest as unknown as Header };
  }

  switch (kind) {
    case "user":
      return { kind: "user", user: rest as ImportUser };
    case "organization":
      if (typeof rest.external_id !== "string" || rest.external_id === "") throw invalid(lineNumber, "is an organization without external_id");
      if (!Array.isArray(rest.members)) rest.members = [];
      return { kind: "organization", organization: rest as unknown as ImportOrganization };
    case "summary":
      return { kind: "summary", summary: rest as unknown as Summary };
    default:
      throw invalid(lineNumber, `has kind ${JSON.stringify(kind)}; expected "user", "organization" or "summary"`);
  }
}

function invalid(lineNumber: number, what: string): CliError {
  return new CliError("invalid_file", `Line ${lineNumber} ${what}.`);
}

export function formatLine(line: Line): string {
  switch (line.kind) {
    case "header":
      return JSON.stringify(line.header);
    case "user":
      return JSON.stringify({ kind: "user", ...line.user });
    case "organization":
      return JSON.stringify({ kind: "organization", ...line.organization });
    case "summary":
      return JSON.stringify({ kind: "summary", ...line.summary });
  }
}

/** Reads a file's lines in order, streaming. */
export async function* readLines(path: string): AsyncGenerator<Line> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const text of rl) {
      n++;
      const line = parseLine(text, n);
      if (line) yield line;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/** The file's SHA-256, so a state file is never applied to a different file. */
export async function fingerprint(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Writes an export. The file is created with mode 0600 and must not exist
 * (`overwrite` replaces one): it holds password hashes and TOTP secrets.
 */
export class FileWriter {
  private readonly stream: WriteStream;
  private failure: Error | undefined;

  constructor(path: string, overwrite: boolean) {
    this.stream = createWriteStream(path, { flags: overwrite ? "w" : "wx", mode: 0o600, encoding: "utf8" });
    this.stream.on("error", (error) => {
      this.failure = error;
    });
  }

  async write(line: Line): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.stream.write(`${formatLine(line)}\n`)) {
      await new Promise<void>((resolve, reject) => {
        this.stream.once("drain", resolve);
        this.stream.once("error", reject);
      });
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.stream.end((error?: Error | null) => (error ? reject(error) : resolve()));
    });
    if (this.failure) throw this.failure;
  }
}
