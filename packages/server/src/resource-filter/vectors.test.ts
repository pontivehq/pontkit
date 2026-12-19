// The resource filter corpus (pontive-spec 60 D13, WP4's design). Its
// original is pontive-conformance's test/testdata/resource-filter-vectors.json,
// which runs every render on Postgres 16 and MySQL 8.4; this copy must stay
// byte-identical (`npm run check:resource-filter-vectors` there compares the
// copies), and the pin below fails if it changes without this test changing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ResourceFilterError } from "./errors";
import { ResourceFilter, type ExplainRow } from "./filter";
import type { ToSqlOptions } from "./sql";

const PIN = "dcdaa0003635b07eec9c095330fe8cc1e736fe790b0d9dc605a579c72c03ba80";

const raw = readFileSync(new URL("./testdata/resource-filter-vectors.json", import.meta.url));

interface Row {
  id: string;
  organization: string | null;
  ancestors: string[] | null;
  parent: string | null;
}

interface CaseOptions {
  columns: ToSqlOptions["columns"];
  hierarchy?: ToSqlOptions["hierarchy"];
  actions?: [string, string][];
  param_start?: number;
  expand_lists?: boolean;
}

interface Render {
  dialect: ToSqlOptions["dialect"];
  param_start?: number;
  expand_lists?: boolean;
  select: string;
  where: string;
  params: unknown[];
}

interface Case {
  name: string;
  answer: unknown;
  options: CaseOptions;
  rows: Row[];
  folders?: { id: string; parent: string | null }[];
  renders: Render[];
  expect: {
    admitted: string[];
    flags?: Record<string, string[]>;
    explain: Record<string, unknown>;
    explain_actions?: Record<string, Record<string, unknown>>;
  };
}

interface Refusal {
  name: string;
  error: string;
  answer: unknown;
  dialect?: string;
  options?: CaseOptions;
  explain_row?: ExplainRow;
  action?: string;
}

const corpus = JSON.parse(raw.toString("utf8")) as { cases: Case[]; refusals: Refusal[] };

/** The corpus's options, in snake_case with actions as pairs, as toSql takes them. */
function toSqlOptions(dialect: string, o: CaseOptions, render?: Pick<Render, "param_start" | "expand_lists">): ToSqlOptions {
  const out: Record<string, unknown> = { dialect, columns: o.columns };
  if (o.hierarchy) out.hierarchy = o.hierarchy;
  if (o.actions) out.actions = Object.fromEntries(o.actions);
  const paramStart = render?.param_start ?? o.param_start;
  if (paramStart !== undefined) out.paramStart = paramStart;
  if (render?.expand_lists ?? o.expand_lists) out.expandLists = true;
  return out as unknown as ToSqlOptions;
}

function explainRow(r: Row): ExplainRow {
  return { id: r.id, organization: r.organization, ancestors: r.ancestors };
}

/** JSON's view of an explanation: what the corpus holds. */
function plain(v: unknown): unknown {
  return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

describe("resource filter corpus", () => {
  it("is the pinned copy", () => {
    expect(createHash("sha256").update(raw).digest("hex")).toBe(PIN);
  });

  for (const c of corpus.cases) {
    describe(c.name, () => {
      const filter = ResourceFilter.from(c.answer as Parameters<typeof ResourceFilter.from>[0]);

      it("renders every dialect as the corpus does", () => {
        for (const r of c.renders) {
          const got = filter.toSql(toSqlOptions(r.dialect, c.options, r));
          expect(got, `${r.dialect}${r.param_start ? ` from $${r.param_start}` : ""}${r.expand_lists ? " expanded" : ""}`).toEqual({
            select: r.select,
            where: r.where,
            params: r.params,
          });
        }
      });

      it("explains every row", () => {
        for (const row of c.rows) expect(plain(filter.explain(explainRow(row))), row.id).toEqual(c.expect.explain[row.id]);
        for (const [action, rows] of Object.entries(c.expect.explain_actions ?? {})) {
          for (const row of c.rows) expect(plain(filter.explain(explainRow(row), action)), `${action} ${row.id}`).toEqual(rows[row.id]);
        }
      });

      it("admits the expected rows on SQLite", () => {
        const r = c.renders.find((x) => x.dialect === "sqlite");
        expect(r).toBeDefined();
        const db = new DatabaseSync(":memory:");
        try {
          db.exec("CREATE TABLE docs (id TEXT, org_id TEXT, ancestor_ids TEXT, parent_id TEXT); CREATE TABLE folders (id TEXT, parent_id TEXT)");
          const insert = db.prepare("INSERT INTO docs VALUES (?, ?, ?, ?)");
          // A NULL ancestors column is SQL NULL, not JSON null.
          for (const row of c.rows) insert.run(row.id, row.organization, row.ancestors === null ? null : JSON.stringify(row.ancestors), row.parent);
          const folder = db.prepare("INSERT INTO folders VALUES (?, ?)");
          for (const f of c.folders ?? []) folder.run(f.id, f.parent);
          const sql = `SELECT d.id${r!.select ? `, ${r!.select}` : ""} FROM docs d WHERE ${r!.where}`;
          const rows = db.prepare(sql).all(...(r!.params as string[])) as Record<string, unknown>[];
          expect(rows.map((x) => x.id).sort()).toEqual(c.expect.admitted);
          for (const [alias, ids] of Object.entries(c.expect.flags ?? {})) {
            for (const x of rows) expect([0, 1], `${String(x.id)}'s ${alias}`).toContain(x[alias]);
            expect(rows.filter((x) => x[alias] === 1).map((x) => x.id).sort(), alias).toEqual(ids);
          }
        } finally {
          db.close();
        }
      });
    });
  }

  for (const r of corpus.refusals) {
    it(`refuses ${r.name} (${r.error})`, () => {
      const attempt = () => {
        const filter = ResourceFilter.from(r.answer as Parameters<typeof ResourceFilter.from>[0]);
        if (r.options) filter.toSql(toSqlOptions(r.dialect!, r.options));
        if (r.explain_row) filter.explain(r.explain_row, r.action);
      };
      expect(attempt).toThrow(ResourceFilterError);
      try {
        attempt();
      } catch (err) {
        expect((err as ResourceFilterError).code).toBe(r.error);
      }
    });
  }
});
