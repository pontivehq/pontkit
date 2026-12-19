/**
 * A resource filter for a TypeORM `SelectQueryBuilder` (pontive-spec 60 D13,
 * *As decided, step 2's shape*): a `where` string with its named
 * `parameters`, and one boolean expression per action for `addSelect`.
 * TypeORM 0.3.20 and later, and 1.x; nothing here imports TypeORM at runtime.
 *
 * QueryBuilder only: `find()` has no action columns, and an empty condition
 * list there returns every row. A query builder's named parameters are
 * global to it, so every call names its own uniquely: two filters in one
 * query never bind each other's values.
 */
import type { DataSource } from "typeorm";
import type { ResourceFilter } from "./filter";
import { checkKeys, checkLayout, checkObject, isConstant, option, planFilter, type ColumnKey, type Term } from "./plan";

/**
 * Where the query keeps what a filter matches, as the query builder's
 * `alias.property` paths (`d.orgId`), which TypeORM turns into its columns.
 */
export interface TypeOrmColumns {
  /** The row's id: its Pontive id, or its external id where the copy names resources by one. */
  id?: string;
  /** The row's organization: its Pontive id or its external id; NULL for the instance's own rows. */
  organization?: string;
  /** The row's ancestors, root side first: a `text[]` in Postgres, a JSON array in MySQL and SQLite. */
  ancestors?: string;
  /** Instead of `ancestors`, with `hierarchy`: the row's parent, which the recursive query walks up from. */
  parent?: string;
}

/** For a copy that keeps only parents: the one table holding the resources rows sit below, all of one type, by its database names. */
export interface TypeOrmHierarchy {
  /** The table, as `folders`. */
  table: string;
  /** Its id column, as `id`. */
  id: string;
  /** Its parent column, as `parent_id`. */
  parent: string;
  /** The type of its rows, as `folder`: a subtree of another type throws `unmapped_type`. */
  type: string;
}

export interface ToTypeOrmOptions<Alias extends string = never> {
  /** The query's DataSource (`qb.connection`), whose driver `type` says the database. */
  dataSource: Pick<DataSource, "options">;
  columns: TypeOrmColumns;
  /** With `columns.parent`: the table the recursive query walks. */
  hierarchy?: TypeOrmHierarchy;
  /** Each of the answer's `more_actions` wanted as a boolean column, by its alias: `{ "doc:update": "can_update" }`. */
  actions?: Readonly<Record<string, Alias>>;
}

export interface TypeOrmFilter<Alias extends string = never> {
  /** The rows the asked action admits: `qb.andWhere(where, parameters)`. */
  where: string;
  /** The values of `where` and `select`, under names no other call uses. */
  parameters: Record<string, unknown>;
  /**
   * One expression per action, by its alias, true or false (never NULL):
   * `qb.addSelect(expression, alias)`, read with `getRawMany()`. Postgres
   * returns a boolean, MySQL, MariaDB and SQLite the number 1 or 0.
   */
  select: { [K in Alias]: string };
}

type Dialect = "postgres" | "mysql" | "sqlite";

/** The drivers whose SQL this writes, by `DataSource.options.type`. */
const DRIVERS: Readonly<Record<string, Dialect>> = {
  postgres: "postgres",
  mysql: "mysql",
  mariadb: "mysql",
  sqlite: "sqlite",
  "better-sqlite3": "sqlite",
  sqljs: "sqlite",
};
const OPTION_KEYS: readonly string[] = ["dataSource", "columns", "hierarchy", "actions"];
const COLUMN_KEYS: readonly ColumnKey[] = ["id", "organization", "ancestors", "parent"];
const HIERARCHY_KEYS = ["table", "id", "parent", "type"] as const;

/** Tells this module's calls apart from another copy's (ES module and CommonJS both loaded). */
const TAG = Math.random().toString(36).slice(2, 6);
let calls = 0;

/**
 * The filter for a TypeORM query builder:
 *
 * ```ts
 * const qb = dataSource.getRepository(Doc).createQueryBuilder("d").where("d.title LIKE :q", { q });
 * const access = toTypeOrm(filter, {
 *   dataSource,
 *   columns: { id: "d.id", organization: "d.orgId", ancestors: "d.ancestorIds" },
 *   actions: { "doc:update": "can_update" },
 * });
 * qb.andWhere(access.where, access.parameters);
 * for (const [alias, expression] of Object.entries(access.select)) qb.addSelect(expression, alias);
 * const rows = await qb.getRawMany();
 * ```
 *
 * Throws `ResourceFilterError` when the filter cannot be written, as `toSql`
 * does: a condition whose column is not mapped (`missing_column`), a driver
 * other than Postgres, MySQL, MariaDB or SQLite (`invalid_option`).
 */
export function toTypeOrm<Alias extends string = never>(filter: ResourceFilter, options: ToTypeOrmOptions<Alias>): TypeOrmFilter<Alias> {
  checkObject(options, "options", "options are required");
  checkKeys(options, OPTION_KEYS, "", "option");
  const type = (options.dataSource as { options?: { type?: unknown } } | null | undefined)?.options?.type;
  if (typeof type !== "string") throw option("dataSource", "dataSource is the query's DataSource");
  if (!Object.hasOwn(DRIVERS, type)) {
    throw option("dataSource", `TypeORM's ${type} driver is not supported: postgres, mysql, mariadb, sqlite, better-sqlite3 or sqljs`);
  }
  const dialect = DRIVERS[type];

  checkObject(options.columns, "columns", "columns are required");
  const given = options.columns as Record<string, unknown>;
  checkKeys(given, COLUMN_KEYS, "columns", "column");
  const columns: Partial<Record<ColumnKey, string>> = {};
  for (const key of COLUMN_KEYS) {
    const value = given[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") throw option(`columns.${key}`, `columns.${key} is not a column`);
    columns[key] = value;
  }

  let hierarchy: TypeOrmHierarchy | undefined;
  if (options.hierarchy !== undefined) {
    const h = options.hierarchy as unknown;
    checkObject(h, "hierarchy", "hierarchy is not an object");
    checkKeys(h, HIERARCHY_KEYS, "hierarchy", "hierarchy field");
    for (const key of HIERARCHY_KEYS) {
      if (typeof h[key] !== "string" || h[key] === "") throw option(`hierarchy.${key}`, `hierarchy.${key} is required`);
    }
    hierarchy = h as unknown as TypeOrmHierarchy;
  }
  const mapped = new Set(Object.keys(columns) as ColumnKey[]);
  checkLayout(mapped, hierarchy !== undefined);

  const plan = planFilter(filter, { mapped, hierarchyType: hierarchy?.type }, options.actions);
  const r = new Renderer(dialect, columns, hierarchy, `pontive_${TAG}${calls++}_`);
  const select: Record<string, string> = {};
  for (const { alias, term } of plan.actions) {
    // A flag is true or false, never NULL: a NULL organization or ancestors
    // column makes a condition NULL.
    const flag = isConstant(term) ? r.render(term) : `${r.render(term)} IS TRUE`;
    // MySQL types it BIGINT, which TypeORM's driver returns as the string
    // "1" or "0" (bigNumberStrings), and "0" is truthy: a DOUBLE comes back
    // as the number 1 or 0, on MariaDB too.
    select[alias] = dialect === "mysql" ? `CAST(${flag} AS DOUBLE)` : flag;
  }
  const where = r.render(plan.where);
  return { where, parameters: r.parameters, select: select as { [K in Alias]: string } };
}

class Renderer {
  readonly parameters: Record<string, unknown> = {};
  private next = 0;

  constructor(
    private readonly dialect: Dialect,
    private readonly columns: Partial<Record<ColumnKey, string>>,
    private readonly hierarchy: TypeOrmHierarchy | undefined,
    private readonly prefix: string,
  ) {}

  render(t: Term): string {
    const col = (key: ColumnKey) => this.columns[key] as string;
    switch (t.op) {
      case "true":
        return "(1=1)";
      case "false":
        return "(1=0)";
      case "or":
        return `(${t.terms.map((x) => this.render(x)).join(" OR ")})`;
      case "and":
        return `(${t.terms.map((x) => this.render(x)).join(" AND ")})`;
      case "isNull":
        return `${col(t.column)} IS NULL`;
      case "isNotNull":
        return `${col(t.column)} IS NOT NULL`;
      case "in":
        return this.in(col(t.column), t.values);
      case "notIn":
        return this.dialect === "postgres"
          ? `NOT (${col(t.column)} = ANY(:${this.param([...t.values])}))`
          : `${col(t.column)} NOT IN (:...${this.param([...t.values])})`;
      case "overlap": {
        const c = col("ancestors");
        switch (this.dialect) {
          case "postgres":
            // One array parameter, typed by the column (text[] or varchar[]).
            return `${c} && :${this.param([...t.values])}`;
          case "mysql":
            // No CAST(? AS JSON), which MariaDB refuses: a string argument is read as JSON.
            return `JSON_OVERLAPS(${c}, :${this.param(JSON.stringify(t.values))})`;
          default:
            return `EXISTS (SELECT 1 FROM json_each(${c}) WHERE value IN (:...${this.param([...t.values])}))`;
        }
      }
      case "tree": {
        const h = this.hierarchy as TypeOrmHierarchy;
        // Aliases of our own, which no query builder alias can be mistaken for.
        return (
          `${col("parent")} IN (WITH RECURSIVE pontive_tree(id) AS (` +
          `SELECT pontive_t.${h.id} FROM ${h.table} pontive_t WHERE ${this.in(`pontive_t.${h.id}`, t.values)} ` +
          `UNION SELECT pontive_t.${h.id} FROM ${h.table} pontive_t JOIN pontive_tree pontive_p ON pontive_t.${h.parent} = pontive_p.id` +
          `) SELECT id FROM pontive_tree)`
        );
      }
    }
  }

  /** Postgres binds the list as one array, `= ANY($1)`, typed by the column; MySQL and SQLite spread it, `IN (?, …)`. */
  private in(c: string, values: readonly string[]): string {
    return this.dialect === "postgres" ? `${c} = ANY(:${this.param([...values])})` : `${c} IN (:...${this.param([...values])})`;
  }

  private param(value: unknown): string {
    const name = `${this.prefix}${this.next++}`;
    this.parameters[name] = value;
    return name;
  }
}
