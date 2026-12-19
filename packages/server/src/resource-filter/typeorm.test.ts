// toTypeOrm: the where, parameters and action columns it writes per driver,
// every refusal, parameter names no two calls share, and the whole corpus on
// SQLite through TypeORM 1.x and 0.3.x query builders (better-sqlite3).
import * as typeorm1 from "typeorm";
import * as typeorm03 from "typeorm-0.3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ResourceFilterError } from "./errors";
import { ResourceFilter } from "./filter";
import { corpus, expected, flagAliases, outcome, renderRefusals, seedSqlite } from "./testdata/corpus";
import { entities, installedVersion, typeOrmOptions, type TypeOrmModule } from "./testdata/typeorm-entities";
import { toTypeOrm } from "./typeorm";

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
  },
});

const source = (type: string) => ({ options: { type } }) as never;
const columns = { id: "d.id", organization: "d.orgId", ancestors: "d.ancestorIds" };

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

/** The where with its parameter names replaced by $0, $1, … in order of use, and the values in that order. */
function normalized(f: { where: string; parameters: Record<string, unknown> }, text = f.where) {
  const names = Object.keys(f.parameters);
  let out = text;
  names.forEach((name, i) => {
    out = out.replaceAll(`:...${name}`, `:...$${i}`).replaceAll(`:${name}`, `:$${i}`);
  });
  return { sql: out, values: names.map((n) => f.parameters[n]) };
}

describe("toTypeOrm", () => {
  it("binds each Postgres list as one array parameter, typed by the column", () => {
    const f = toTypeOrm(alice, { dataSource: source("postgres"), columns });
    expect(normalized(f)).toEqual({
      sql: "(d.orgId = ANY(:$0) OR d.ancestorIds && :$1 OR d.id = ANY(:$2))",
      values: [["acct-7", "acct-8"], ["folder:fin"], ["doc-4"]],
    });
  });

  it("spreads MySQL's and MariaDB's lists and writes the overlap on one JSON parameter", () => {
    for (const type of ["mysql", "mariadb"]) {
      expect(normalized(toTypeOrm(alice, { dataSource: source(type), columns }))).toEqual({
        sql: "(d.orgId IN (:...$0) OR JSON_OVERLAPS(d.ancestorIds, :$1) OR d.id IN (:...$2))",
        values: [["acct-7", "acct-8"], '["folder:fin"]', ["doc-4"]],
      });
    }
  });

  it("writes SQLite's overlap through json_each", () => {
    for (const type of ["sqlite", "better-sqlite3", "sqljs"]) {
      expect(normalized(toTypeOrm(alice, { dataSource: source(type), columns }))).toEqual({
        sql: "(d.orgId IN (:...$0) OR EXISTS (SELECT 1 FROM json_each(d.ancestorIds) WHERE value IN (:...$1)) OR d.id IN (:...$2))",
        values: [["acct-7", "acct-8"], ["folder:fin"], ["doc-4"]],
      });
    }
  });

  it("names every parameter apart from any other call's, so two filters in one query builder never mix", () => {
    const a = toTypeOrm(alice, { dataSource: source("postgres"), columns });
    const b = toTypeOrm(alice, { dataSource: source("postgres"), columns });
    const names = [...Object.keys(a.parameters), ...Object.keys(b.parameters)];
    expect(new Set(names).size).toBe(6);
    for (const name of names) expect(name).toMatch(/^pontive_[a-z0-9]+_\d+$/);
    for (const name of Object.keys(b.parameters)) expect(a.where).not.toContain(`:${name})`);
  });

  it("makes each action an expression that is true or false, never NULL", () => {
    const f = toTypeOrm(alice, {
      dataSource: source("postgres"),
      columns,
      actions: { "doc:update": "can_update", "doc:delete": "can_delete" },
    });
    expect(Object.keys(f.select)).toEqual(["can_update", "can_delete"]);
    expect(normalized(f, f.select.can_update).sql).toBe("(d.ancestorIds && :$0) IS TRUE");
    expect(f.select.can_delete).toBe("(1=0)");
  });

  it("casts MySQL's flags to a number, which TypeORM's bigNumberStrings would make the truthy string \"0\"", () => {
    for (const type of ["mysql", "mariadb"]) {
      const f = toTypeOrm(alice, { dataSource: source(type), columns, actions: { "doc:update": "can_update", "doc:delete": "can_delete" } });
      expect(normalized(f, f.select.can_update).sql).toBe("CAST((JSON_OVERLAPS(d.ancestorIds, :$0)) IS TRUE AS DOUBLE)");
      expect(f.select.can_delete).toBe("CAST((1=0) AS DOUBLE)");
    }
  });

  it("writes no row as (1=0), never an empty list", () => {
    for (const answer of [{ kind: "none" }, { kind: "conditional", conditions: {} }]) {
      expect(toTypeOrm(ResourceFilter.from(answer), { dataSource: source("mysql"), columns })).toEqual({
        where: "(1=0)",
        parameters: {},
        select: {},
      });
    }
  });

  it("keeps the instance's own rows when it leaves suspended organizations out", () => {
    const f = ResourceFilter.from({ kind: "all", suspended_organizations: [{ type: "org", id: "org_s" }] });
    expect(normalized(toTypeOrm(f, { dataSource: source("postgres"), columns })).sql).toBe(
      "(d.orgId IS NULL OR NOT (d.orgId = ANY(:$0)))",
    );
    expect(normalized(toTypeOrm(f, { dataSource: source("sqlite"), columns })).sql).toBe("(d.orgId IS NULL OR d.orgId NOT IN (:...$0))");
  });

  it("walks a parent-only copy under aliases of its own", () => {
    const f = ResourceFilter.from({ kind: "conditional", conditions: { subtrees: [{ type: "folder", external_id: "fin" }] } });
    const out = toTypeOrm(f, {
      dataSource: source("mysql"),
      columns: { id: "d.id", parent: "d.parentId" },
      hierarchy: { table: "folders", id: "id", parent: "parent_id", type: "folder" },
    });
    expect(normalized(out).sql).toBe(
      "(d.parentId IN (WITH RECURSIVE pontive_tree(id) AS (SELECT pontive_t.id FROM folders pontive_t WHERE pontive_t.id IN (:...$0) " +
        "UNION SELECT pontive_t.id FROM folders pontive_t JOIN pontive_tree pontive_p ON pontive_t.parent_id = pontive_p.id) SELECT id FROM pontive_tree))",
    );
  });

  describe("refuses", () => {
    it("a driver it does not write for", () => {
      refused(() => toTypeOrm(alice, { columns } as never), "invalid_option", "dataSource");
      for (const type of ["oracle", "mssql", "cockroachdb", "aurora-postgres", "aurora-mysql", "spanner", "capacitor", "mongodb"]) {
        refused(() => toTypeOrm(alice, { dataSource: source(type), columns }), "invalid_option", "dataSource");
      }
    });

    it("options it does not know", () => {
      refused(() => toTypeOrm(alice, undefined as never), "invalid_option", "options");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns, paramPrefix: "x" } as never), "invalid_option", "paramPrefix");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres") } as never), "invalid_option", "columns");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: { ...columns, title: "d.title" } } as never), "invalid_option", "columns.title");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: { ...columns, id: "" } }), "invalid_option", "columns.id");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns, actions: { "doc:update": "" } }), "invalid_option", "actions.doc:update");
      const h = { table: "folders", id: "id", parent: "parent_id", type: "folder" };
      const parent = { id: "d.id", parent: "d.parentId" };
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: parent, hierarchy: { ...h, table: "" } }), "invalid_option", "hierarchy.table");
      refused(
        () => toTypeOrm(alice, { dataSource: source("postgres"), columns: parent, hierarchy: { ...h, depth: 2 } as never }),
        "invalid_option",
        "hierarchy.depth",
      );
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: { ...parent, ancestors: "d.a" }, hierarchy: h }), "invalid_option", "hierarchy");
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: { id: "d.id" }, hierarchy: h }), "missing_column", "columns.parent");
    });

    it("a condition whose column is not mapped, and an action not asked", () => {
      refused(() => toTypeOrm(alice, { dataSource: source("postgres"), columns: { id: "d.id", ancestors: "d.a" } }), "missing_column", "columns.organization");
      refused(
        () => toTypeOrm(alice, { dataSource: source("postgres"), columns, actions: { "doc:archive": "can_archive" } }),
        "unknown_action",
        "doc:archive",
      );
    });

    for (const r of renderRefusals) {
      it(`as the corpus does: ${r.name} (${r.error})`, () => {
        refused(() => toTypeOrm(ResourceFilter.from(r.answer), typeOrmOptions(source(r.dialect!), r.options!)), r.error);
      });
    }
  });
});

for (const [label, T] of [
  [`TypeORM ${installedVersion("typeorm")}`, typeorm1],
  [`TypeORM ${installedVersion("typeorm-0.3")}`, typeorm03],
] as [string, unknown][]) {
  describe(`toTypeOrm on SQLite (${label}, better-sqlite3)`, () => {
    const t = T as TypeOrmModule;
    const { Doc, Folder } = entities(t, "sqlite");
    const ds = new t.DataSource({ type: "better-sqlite3", database: ":memory:", entities: [Doc, Folder], synchronize: false });
    const connection = () => (ds.driver as { databaseConnection: Parameters<typeof seedSqlite>[0] }).databaseConnection;

    beforeAll(async () => {
      await ds.initialize();
    });
    afterAll(async () => {
      await ds.destroy();
    });

    for (const c of corpus.cases) {
      it(c.name, async () => {
        seedSqlite(connection(), c);
        const access = toTypeOrm(ResourceFilter.from(c.answer), typeOrmOptions(ds, c.options));
        const qb = ds.getRepository(Doc).createQueryBuilder("d").select("d.id", "id").andWhere(access.where, access.parameters);
        for (const [alias, expression] of Object.entries(access.select)) qb.addSelect(expression, alias);
        expect(outcome(await qb.getRawMany(), flagAliases(c))).toEqual(expected(c));
      });
    }

    it("keeps two filters in one query builder apart", async () => {
      const c = corpus.cases.find((x) => x.name === "organizations, subtrees and resources together")!;
      seedSqlite(connection(), c);
      const first = toTypeOrm(ResourceFilter.from(c.answer), typeOrmOptions(ds, c.options));
      const second = toTypeOrm(
        ResourceFilter.from({ kind: "conditional", conditions: { organizations: [{ type: "org", external_id: "acct-7" }] } }),
        { dataSource: ds as never, columns: { organization: "d.orgId" } },
      );
      const qb = ds
        .getRepository(Doc)
        .createQueryBuilder("d")
        .select("d.id", "id")
        .where("d.id <> :id", { id: "doc-4" })
        .andWhere(first.where, first.parameters)
        .andWhere(second.where, second.parameters);
      const rows = await qb.getRawMany();
      const acct7 = new Set(c.rows.filter((r) => r.organization === "acct-7").map((r) => r.id));
      expect(rows.map((r) => String(r.id)).sort()).toEqual(c.expect.admitted.filter((id) => id !== "doc-4" && acct7.has(id)));
    });
  });
}

