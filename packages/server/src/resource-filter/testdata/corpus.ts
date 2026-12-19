// The resource filter corpus as the ORM adapters' tests read it (test-only:
// the build leaves testdata out). Its cases are toSql's; each adapter maps
// the corpus's column keys to its own columns and must admit the same rows
// and flags, on SQLite in the ordinary run and on Postgres and MySQL in
// orms.databases.test.ts.
import { readFileSync } from "node:fs";

export interface CorpusRow {
  id: string;
  organization: string | null;
  ancestors: string[] | null;
  parent: string | null;
}

export interface CorpusOptions {
  columns: Partial<Record<"id" | "organization" | "ancestors" | "parent" | "title", string>>;
  hierarchy?: { table: string; id: string; parent: string; type: string };
  actions?: [string, string][];
  param_start?: number;
}

export interface CorpusCase {
  name: string;
  answer: unknown;
  options: CorpusOptions;
  rows: CorpusRow[];
  folders?: { id: string; parent: string | null }[];
  expect: {
    admitted: string[];
    flags?: Record<string, string[]>;
  };
}

export interface CorpusRefusal {
  name: string;
  error: string;
  answer: unknown;
  dialect?: string;
  options?: CorpusOptions;
}

export const corpus = JSON.parse(readFileSync(new URL("./resource-filter-vectors.json", import.meta.url), "utf8")) as {
  cases: CorpusCase[];
  refusals: CorpusRefusal[];
};

/**
 * The refusals an adapter meets when it renders: those with options, but
 * the dialect and `param_start`, which are `toSql`'s own options.
 */
export const renderRefusals: CorpusRefusal[] = corpus.refusals.filter(
  (r) => r.options !== undefined && r.dialect !== "oracle" && r.options.param_start === undefined,
);

export function actionsOf(c: { options: CorpusOptions }): Record<string, string> | undefined {
  return c.options.actions ? Object.fromEntries(c.options.actions) : undefined;
}

/** A row's ancestors as a JSON column holds them; a NULL column is SQL NULL, not JSON null. */
export function json(ancestors: string[] | null): string | null {
  return ancestors === null ? null : JSON.stringify(ancestors);
}

/**
 * The admitted ids and, per flag, the admitted ids whose column is true.
 * Throws unless every flag is true or false (or MySQL's and SQLite's
 * number 1 or 0): never NULL, and never the string "0", which is truthy.
 */
export function outcome(
  rows: Record<string, unknown>[],
  flags: readonly string[],
): { admitted: string[]; flags: Record<string, string[]> } {
  for (const r of rows) {
    for (const f of flags) {
      if (![true, false, 1, 0, 1n, 0n].includes(r[f] as never)) {
        throw new Error(`${String(r.id)}'s ${f} is ${String(r[f])}, not true or false`);
      }
    }
  }
  const sorted = (ids: string[]) => [...ids].sort();
  return {
    admitted: sorted(rows.map((r) => String(r.id))),
    flags: Object.fromEntries(
      flags.map((f) => [f, sorted(rows.filter((r) => r[f] === true || r[f] === 1 || r[f] === 1n).map((r) => String(r.id)))]),
    ),
  };
}

export function expected(c: CorpusCase): { admitted: string[]; flags: Record<string, string[]> } {
  return { admitted: c.expect.admitted, flags: c.expect.flags ?? {} };
}

/** The aliases of the case's actions, the flags it expects. */
export function flagAliases(c: CorpusCase): string[] {
  return (c.options.actions ?? []).map(([, alias]) => alias);
}

/** Creates the case's tables in a SQLite database and inserts its rows. */
export function seedSqlite(
  db: { exec(sql: string): unknown; prepare(sql: string): { run(...values: unknown[]): unknown } },
  c: CorpusCase,
): void {
  db.exec("DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS folders");
  db.exec("CREATE TABLE docs (id TEXT PRIMARY KEY, org_id TEXT, ancestor_ids TEXT, parent_id TEXT, title TEXT)");
  db.exec("CREATE TABLE folders (id TEXT PRIMARY KEY, parent_id TEXT)");
  const doc = db.prepare("INSERT INTO docs (id, org_id, ancestor_ids, parent_id) VALUES (?, ?, ?, ?)");
  for (const r of c.rows) doc.run(r.id, r.organization, json(r.ancestors), r.parent);
  const folder = db.prepare("INSERT INTO folders VALUES (?, ?)");
  for (const f of c.folders ?? []) folder.run(f.id, f.parent);
}
