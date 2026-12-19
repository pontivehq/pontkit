// toDrizzle: the SQL it writes per database, every refusal, the gotchas
// (one array parameter in Postgres, flags as booleans, no empty list), and
// the whole corpus on SQLite through drizzle-orm's better-sqlite3 driver.
import Database from "better-sqlite3";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { alias as pgAlias, PgDialect } from "drizzle-orm/pg-core";
import { alias as sqliteAlias, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { toDrizzle } from "./drizzle";
import { ResourceFilterError } from "./errors";
import { ResourceFilter } from "./filter";
import { corpus, expected, flagAliases, outcome, renderRefusals, seedSqlite } from "./testdata/corpus";
import { byDialect, drizzleOptions, mysql, pg, sqlite } from "./testdata/drizzle-tables";

const alice = ResourceFilter.from({
  kind: "conditional",
  conditions: {
    organizations: [{ type: "org", external_id: "acct-7" }, { type: "org", external_id: "acct-8" }],
    subtrees: [{ type: "folder", external_id: "fin", include_self: false }],
    resources: [{ type: "doc", external_id: "doc-4" }],
  },
  more_actions: {
    "doc:update": { kind: "conditional", conditions: { subtrees: [{ type: "folder", external_id: "fin" }] } },
    "doc:delete": { kind: "none" },
    "doc:share": { kind: "all" },
  },
});

const pgQuery = (s: SQL) => new PgDialect().sqlToQuery(s);
const mysqlQuery = (s: SQL) => new MySqlDialect().sqlToQuery(s);
const sqliteQuery = (s: SQL) => new SQLiteSyncDialect().sqlToQuery(s);

function refused(attempt: () => unknown, code: string, field?: string): void {
  let error: unknown;
  try {
    attempt();
  } catch (err) {
    error = err;
  }
  expect(error, "refused").toBeInstanceOf(ResourceFilterError);
  expect((error as ResourceFilterError).code).toBe(code);
  if (field !== undefined) expect((error as ResourceFilterError).field).toBe(field);
}

describe("toDrizzle", () => {
  const columns = { id: pg.docs.id, organization: pg.docs.orgId, ancestors: pg.docs.ancestorIds };

  it("binds each Postgres list as one array parameter, typed by the column", () => {
    const { where } = toDrizzle(alice, { columns });
    expect(pgQuery(where)).toMatchObject({
      sql: '("docs"."org_id" = ANY($1) OR "docs"."ancestor_ids" && $2 OR "docs"."id" = ANY($3))',
      params: [["acct-7", "acct-8"], ["folder:fin"], ["doc-4"]],
    });
  });

  it("writes MySQL's overlap as JSON_OVERLAPS on one JSON parameter, and lists as IN", () => {
    const { where } = toDrizzle(alice, { columns: { id: mysql.docs.id, organization: mysql.docs.orgId, ancestors: mysql.docs.ancestorIds } });
    const q = mysqlQuery(where);
    expect(q.sql).toBe("(`docs`.`org_id` IN (?, ?) OR JSON_OVERLAPS(`docs`.`ancestor_ids`, ?) OR `docs`.`id` IN (?))");
    expect(q.params).toEqual(["acct-7", "acct-8", '["folder:fin"]', "doc-4"]);
  });

  it("writes SQLite's overlap through json_each, one parameter per value", () => {
    const { where } = toDrizzle(alice, { columns: { id: sqlite.docs.id, organization: sqlite.docs.orgId, ancestors: sqlite.docs.ancestorIds } });
    const q = sqliteQuery(where);
    expect(q.sql).toBe(
      '("docs"."org_id" IN (?, ?) OR EXISTS (SELECT 1 FROM json_each("docs"."ancestor_ids") WHERE value IN (?)) OR "docs"."id" IN (?))',
    );
    expect(q.params).toEqual(["acct-7", "acct-8", "folder:fin", "doc-4"]);
  });

  it("makes each action a column that is true or false, never NULL", () => {
    const { select } = toDrizzle(alice, {
      columns,
      actions: { "doc:update": "canUpdate", "doc:delete": "canDelete", "doc:share": "canShare" },
    });
    expect(Object.keys(select)).toEqual(["canUpdate", "canDelete", "canShare"]);
    expect(pgQuery(select.canUpdate).sql).toBe('("docs"."ancestor_ids" && $1) IS TRUE');
    expect(pgQuery(select.canDelete).sql).toBe("(1=0)");
    expect(pgQuery(select.canShare).sql).toBe("(1=1)");
    // MySQL and SQLite return 1 or 0: the column reads as a boolean.
    const decoder = (select.canUpdate as unknown as { decoder: { mapFromDriverValue(v: unknown): unknown } }).decoder;
    expect([1, 0, true, false, 1n, 0n, "1", "0", "t", "f", null].map((v) => decoder.mapFromDriverValue(v))).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  it("writes no row as (1=0), never an empty list", () => {
    for (const answer of [{ kind: "none" }, { kind: "conditional", conditions: {} }]) {
      const { where } = toDrizzle(ResourceFilter.from(answer), { columns });
      expect(pgQuery(where)).toMatchObject({ sql: "(1=0)", params: [] });
    }
    expect(pgQuery(toDrizzle(ResourceFilter.from({ kind: "all" }), { columns: {} }).where)).toMatchObject({ sql: "(1=1)", params: [] });
  });

  it("keeps the instance's own rows when it leaves suspended organizations out", () => {
    const f = ResourceFilter.from({ kind: "all", suspended_organizations: [{ type: "org", id: "org_s" }] });
    expect(pgQuery(toDrizzle(f, { columns }).where)).toMatchObject({
      sql: '("docs"."org_id" IS NULL OR NOT ("docs"."org_id" = ANY($1)))',
      params: [["org_s"]],
    });
    expect(sqliteQuery(toDrizzle(f, { columns: { organization: sqlite.docs.orgId } }).where)).toMatchObject({
      sql: '("docs"."org_id" IS NULL OR "docs"."org_id" NOT IN (?))',
      params: ["org_s"],
    });
  });

  it("renders a table alias's columns under the alias", () => {
    const d = pgAlias(pg.docs, "d");
    const { where } = toDrizzle(alice, { columns: { id: d.id, organization: d.orgId, ancestors: d.ancestorIds } });
    expect(pgQuery(where).sql).toBe('("d"."org_id" = ANY($1) OR "d"."ancestor_ids" && $2 OR "d"."id" = ANY($3))');
  });

  it("walks a parent-only copy with a recursive query on the hierarchy's table", () => {
    const f = ResourceFilter.from({
      kind: "conditional",
      conditions: { subtrees: [{ type: "folder", external_id: "fin" }] },
    });
    const { where } = toDrizzle(f, {
      columns: { id: pg.docs.id, parent: pg.docs.parentId },
      hierarchy: { table: pg.folders, id: pg.folders.id, parent: pg.folders.parentId, type: "folder" },
    });
    expect(pgQuery(where)).toMatchObject({
      sql:
        '("docs"."parent_id" IN (WITH RECURSIVE pontive_tree(id) AS (SELECT "folders"."id" FROM "folders" WHERE "folders"."id" = ANY($1) ' +
        'UNION SELECT "folders"."id" FROM "folders" JOIN pontive_tree pontive_p ON "folders"."parent_id" = pontive_p.id) SELECT id FROM pontive_tree))',
      params: [["fin"]],
    });
  });

  describe("refuses", () => {
    const hierarchy = { table: sqlite.folders, id: sqlite.folders.id, parent: sqlite.folders.parentId, type: "folder" };

    it("options that are not Drizzle's", () => {
      refused(() => toDrizzle(alice, undefined as never), "invalid_option", "options");
      refused(() => toDrizzle(alice, { columns, dialect: "postgres" } as never), "invalid_option", "dialect");
      refused(() => toDrizzle(alice, {} as never), "invalid_option", "columns");
      refused(() => toDrizzle(alice, { columns: { ...columns, title: pg.docs.title } } as never), "invalid_option", "columns.title");
      refused(() => toDrizzle(alice, { columns: { ...columns, id: "d.id" } } as never), "invalid_option", "columns.id");
      refused(() => toDrizzle(alice, { columns, actions: { "doc:update": "" } }), "invalid_option", "actions.doc:update");
      refused(() => toDrizzle(alice, { columns, actions: [] as never }), "invalid_option", "actions");
    });

    it("columns of more than one database", () => {
      refused(
        () => toDrizzle(alice, { columns: { id: pg.docs.id, organization: mysql.docs.orgId, ancestors: pg.docs.ancestorIds } }),
        "invalid_option",
        "columns",
      );
      refused(() => toDrizzle(alice, { columns: { id: pg.docs.id, parent: pg.docs.parentId }, hierarchy }), "invalid_option", "columns");
    });

    it("a hierarchy that is not one table's", () => {
      const columns = { id: sqlite.docs.id, parent: sqlite.docs.parentId };
      refused(() => toDrizzle(alice, { columns, hierarchy: { ...hierarchy, table: "folders" as never } }), "invalid_option", "hierarchy.table");
      refused(
        () => toDrizzle(alice, { columns, hierarchy: { ...hierarchy, table: sqliteAlias(sqlite.folders, "f") } }),
        "invalid_option",
        "hierarchy.table",
      );
      refused(() => toDrizzle(alice, { columns, hierarchy: { ...hierarchy, parent: sqlite.docs.parentId } }), "invalid_option", "hierarchy.parent");
      refused(() => toDrizzle(alice, { columns, hierarchy: { ...hierarchy, type: "" } }), "invalid_option", "hierarchy.type");
      refused(() => toDrizzle(alice, { columns, hierarchy: { ...hierarchy, depth: 3 } as never }), "invalid_option", "hierarchy.depth");
      refused(() => toDrizzle(alice, { columns: { ...columns, ancestors: sqlite.docs.ancestorIds }, hierarchy }), "invalid_option", "hierarchy");
      refused(() => toDrizzle(alice, { columns: { id: sqlite.docs.id }, hierarchy }), "missing_column", "columns.parent");
      refused(() => toDrizzle(alice, { columns }), "invalid_option", "hierarchy");
      const other = ResourceFilter.from({ kind: "conditional", conditions: { subtrees: [{ type: "project", id: "p1" }] } });
      refused(() => toDrizzle(other, { columns, hierarchy }), "unmapped_type", "conditions.subtrees[0]");
    });

    it("a condition whose column is not mapped, an action's too, and an action not asked", () => {
      refused(() => toDrizzle(alice, { columns: { id: pg.docs.id, organization: pg.docs.orgId } }), "missing_column", "columns.ancestors");
      const f = ResourceFilter.from({
        kind: "all",
        more_actions: { "doc:update": { kind: "conditional", conditions: { subtrees: [{ type: "folder", id: "f1" }] } } },
      });
      refused(() => toDrizzle(f, { columns: { id: pg.docs.id }, actions: { "doc:update": "canUpdate" } }), "missing_column", "columns.ancestors");
      refused(() => toDrizzle(alice, { columns, actions: { "doc:archive": "canArchive" } }), "unknown_action", "doc:archive");
    });

    for (const r of renderRefusals) {
      it(`as the corpus does: ${r.name} (${r.error})`, () => {
        refused(() => toDrizzle(ResourceFilter.from(r.answer), drizzleOptions(byDialect[r.dialect!], r.options!)), r.error);
      });
    }
  });
});

describe("toDrizzle on SQLite (better-sqlite3)", () => {
  const { docs } = sqlite;

  for (const c of corpus.cases) {
    it(c.name, () => {
      const conn = new Database(":memory:");
      try {
        seedSqlite(conn, c);
        const db = drizzle(conn);
        const access = toDrizzle(ResourceFilter.from(c.answer), drizzleOptions(sqlite, c.options));
        const rows = db.select({ id: docs.id, ...access.select }).from(docs).where(access.where).all() as Record<string, unknown>[];
        const flags = flagAliases(c);
        for (const row of rows) for (const f of flags) expect(typeof row[f], `${String(row.id)}'s ${f}`).toBe("boolean");
        expect(outcome(rows, flags)).toEqual(expected(c));
      } finally {
        conn.close();
      }
    });
  }

  it("ANDs with the caller's own conditions", () => {
    const c = corpus.cases.find((x) => x.name === "a subtree, a resource and two more actions")!;
    const conn = new Database(":memory:");
    try {
      seedSqlite(conn, c);
      const db = drizzle(conn);
      const access = toDrizzle(ResourceFilter.from(c.answer), drizzleOptions(sqlite, c.options));
      const rows = db.select({ id: docs.id }).from(docs).where(and(eq(docs.orgId, "acct-7"), sql`${docs.id} <> ${"doc-4"}`, access.where)).all();
      expect(rows.map((r) => r.id).sort()).toEqual(c.expect.admitted.filter((id) => id !== "doc-4"));
      const none = toDrizzle(ResourceFilter.from({ kind: "none" }), { columns: { id: docs.id } });
      expect(db.select({ id: docs.id }).from(docs).where(and(eq(docs.orgId, "acct-7"), none.where)).all()).toEqual([]);
    } finally {
      conn.close();
    }
  });
});
