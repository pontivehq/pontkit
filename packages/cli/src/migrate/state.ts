/**
 * `.pontive-import-state.json`, beside the imported file: which run the file
 * is going into and how far the apply got, so an interrupted `import --apply`
 * continues where it stopped (spec 46 §17). Batches are idempotent anyway
 * (§5.4); the state saves re-sending them and keeps one run per file.
 */
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CliError } from "../errors";

export const STATE_FILE = ".pontive-import-state.json";

export interface ImportState {
  version: 1;
  /** The imported file's name, for people reading the state. */
  file: string;
  /** Its SHA-256: a state is never applied to a different file. */
  sha256: string;
  run_id: string;
  /** The options and source the run was created with, to tell when flags changed. */
  run_fingerprint: string;
  /** The phase in progress, or `done`. */
  phase: "users" | "organizations" | "done";
  /** Batches applied, counted from 1 within each phase. */
  users_batches_applied: number;
  organizations_batches_applied: number;
  updated_at: string;
}

export function statePath(file: string): string {
  return join(dirname(file), STATE_FILE);
}

/** The state for this file, or undefined when there is none or it is for another file. */
export async function loadState(file: string, sha256: string): Promise<ImportState | undefined> {
  let text: string;
  try {
    text = await readFile(statePath(file), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }

  let state: ImportState;
  try {
    state = JSON.parse(text) as ImportState;
  } catch {
    throw new CliError("state_invalid", `${statePath(file)} is not valid JSON. Delete it to start over.`);
  }
  if (state.version !== 1 || state.file !== basename(file)) return undefined;
  if (state.sha256 !== sha256) {
    throw new CliError(
      "state_mismatch",
      `${statePath(file)} belongs to an earlier version of ${basename(file)} (run ${state.run_id}). Delete it to import the changed file into a new run, or pass --run ${state.run_id} to continue that run with it.`,
      undefined,
      { run_id: state.run_id },
    );
  }

  return state;
}

/** Written atomically: a crash mid-write leaves the previous state. */
export async function saveState(file: string, state: ImportState): Promise<void> {
  const path = statePath(file);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export async function removeState(file: string): Promise<void> {
  await rm(statePath(file), { force: true });
}
