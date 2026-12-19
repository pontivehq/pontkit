/**
 * A resource filter as Drizzle `SQL` (pontive-spec 60 D13, *As decided, step
 * 2's shape*): a `where` for `.where()` and one boolean column per action
 * for `.select()`. The columns are the table's own Drizzle columns, which
 * say the database (Postgres, MySQL or SQLite) and render with the query's
 * table aliases and casing. Every value from the answer is a bound parameter.
 */
import { Column, Table, entityKind, is, sql, type SQL } from "drizzle-orm";
import type { ResourceFilter } from "./filter";
import { checkKeys, checkLayout, checkObject, isConstant, option, planFilter, type ColumnKey, type Term } from "./plan";

/** The table's Drizzle columns holding what a filter matches, as `docs.orgId`. */
export interface DrizzleColumns {
  /** The row's id: its Pontive id, or its external id where the copy names resources by one. */
  id?: Column;
  /** The row's organization: its Pontive id or its external id; NULL for the instance's own rows. */
  organization?: Column;
  /** The row's ancestors, root side first: a `text[]` in Postgres, a JSON array in MySQL and SQLite. */
  ancestors?: Column;
  /** Instead of `ancestors`, with `hierarchy`: the row's parent, which the recursive query walks up from. */
  parent?: Column;
}

/** For a copy that keeps only parents: the one table holding the resources rows sit below, all of one type. */
export interface DrizzleHierarchy {
  /** The table, as `folders` (not an alias). */
  table: Table;
  /** Its id column, as `folders.id`. */
  id: Column;
  /** Its parent column, as `folders.parentId`. */
  parent: Column;
  /** The type of its rows, as `folder`: a subtree of another type throws `unmapped_type`. */
  type: string;
}

export interface ToDrizzleOptions<Alias extends string = never> {
  columns: DrizzleColumns;
  /** With `columns.parent`: the table the recursive query walks. */
  hierarchy?: DrizzleHierarchy;
  /** Each of the answer's `more_actions` wanted as a boolean column, by its key in `select`: `{ "doc:update": "canUpdate" }`. */
  actions?: Readonly<Record<string, Alias>>;
}

export interface DrizzleFilter<Alias extends string = never> {
  /** The rows the asked action admits: `and()` it with your own conditions. */
  where: SQL;
  /** One column per action, true or false (never NULL): spread it into `select()`. */
  select: { [K in Alias]: SQL<boolean> };
}

type Dialect = "postgres" | "mysql" | "sqlite";

const OPTION_KEYS: readonly string[] = ["columns", "hierarchy", "actions"];
const COLUMN_KEYS: readonly ColumnKey[] = ["id", "organization", "ancestors", "parent"];
const HIERARCHY_KEYS: readonly string[] = ["table", "id", "parent", "type"];
/** Each dialect's column class, by the entity kind Drizzle's own `is()` compares. */
const KINDS: Readonly<Record<string, Dialect>> = { PgColumn: "postgres", MySqlColumn: "mysql", SQLiteColumn: "sqlite" };
const IS_ALIAS = Symbol.for("drizzle:IsAlias");

/**
 * The filter as a Drizzle `where` and action columns:
 *
 * ```ts
 * const access = toDrizzle(filter, {
 *   columns: { id: docs.id, organization: docs.orgId, ancestors: docs.ancestorIds },
 *   actions: { "doc:update": "canUpdate" },
 * });
 * await db.select({ id: docs.id, title: docs.title, ...access.select }).from(docs).where(and(mine, access.where));
 * ```
 *
 * Throws `ResourceFilterError` when the filter cannot be written, as
 * `toSql` does: a condition whose column is not mapped (`missing_column`),
 * columns of more than one database or not Drizzle's (`invalid_option`).
 */
export function toDrizzle<Alias extends string = never>(filter: ResourceFilter, options: ToDrizzleOptions<Alias>): DrizzleFilter<Alias> {
  checkObject(options, "options", "options are required");
  checkKeys(options, OPTION_KEYS, "", "option");
  checkObject(options.columns, "columns", "columns are required");
  const given = options.columns as Record<string, unknown>;
  checkKeys(given, COLUMN_KEYS, "columns", "column");

  const columns: Partial<Record<ColumnKey, Column>> = {};
  const dialects = new Set<Dialect>();
  const column = (value: unknown, field: string): Column => {
    if (!is(value, Column)) throw option(field, `${field} is not a Drizzle column`);
    const d = dialectOf(value);
    if (d === undefined) throw option(field, `${field} is not a Postgres, MySQL or SQLite column`);
    dialects.add(d);
    return value;
  };
  for (const key of COLUMN_KEYS) {
    if (given[key] !== undefined) columns[key] = column(given[key], `columns.${key}`);
  }

  let hierarchy: DrizzleHierarchy | undefined;
  if (options.hierarchy !== undefined) {
    const h = options.hierarchy as unknown;
    checkObject(h, "hierarchy", "hierarchy is not an object");
    checkKeys(h, HIERARCHY_KEYS, "hierarchy", "hierarchy field");
    if (!is(h.table, Table)) throw option("hierarchy.table", "hierarchy.table is not a Drizzle table");
    // An alias renders as its alias alone, which names no table in FROM.
    if ((h.table as unknown as Record<symbol, unknown>)[IS_ALIAS] === true) throw option("hierarchy.table", "hierarchy.table is an alias: give the table");
    const id = column(h.id, "hierarchy.id");
    const parent = column(h.parent, "hierarchy.parent");
    for (const [c, field] of [
      [id, "hierarchy.id"],
      [parent, "hierarchy.parent"],
    ] as const) {
      if (c.table !== h.table) throw option(field, `${field} is not a column of hierarchy.table`);
    }
    if (typeof h.type !== "string" || h.type === "") throw option("hierarchy.type", "hierarchy.type is required");
    hierarchy = { table: h.table, id, parent, type: h.type };
  }
  if (dialects.size > 1) throw option("columns", `the columns are of ${[...dialects].join(" and ")}: give one database's`);
  const mapped = new Set(Object.keys(columns) as ColumnKey[]);
  checkLayout(mapped, hierarchy !== undefined);

  const plan = planFilter(filter, { mapped, hierarchyType: hierarchy?.type }, options.actions);
  const [dialect] = dialects;
  const r = new Renderer(dialect, columns, hierarchy);

  const select: Record<string, SQL<boolean>> = {};
  for (const { alias, term } of plan.actions) {
    // A flag is true or false, never NULL: a NULL organization or ancestors
    // column makes a condition NULL. MySQL and SQLite return 1 or 0.
    select[alias] = (isConstant(term) ? sql<boolean>`${r.render(term)}` : sql<boolean>`${r.render(term)} IS TRUE`).mapWith(toBoolean);
  }
  return { where: r.render(plan.where), select: select as { [K in Alias]: SQL<boolean> } };
}

class Renderer {
  constructor(
    private readonly dialect: Dialect | undefined,
    private readonly columns: Partial<Record<ColumnKey, Column>>,
    private readonly hierarchy: DrizzleHierarchy | undefined,
  ) {}

  render(t: Term): SQL {
    const col = (key: ColumnKey) => this.columns[key] as Column;
    switch (t.op) {
      case "true":
        return sql.raw("(1=1)");
      case "false":
        return sql.raw("(1=0)");
      case "or":
        return sql`(${sql.join(
          t.terms.map((x) => this.render(x)),
          sql.raw(" OR "),
        )})`;
      case "and":
        return sql`(${sql.join(
          t.terms.map((x) => this.render(x)),
          sql.raw(" AND "),
        )})`;
      case "isNull":
        return sql`${col(t.column)} IS NULL`;
      case "isNotNull":
        return sql`${col(t.column)} IS NOT NULL`;
      case "in":
        return this.in(col(t.column), t.values);
      case "notIn":
        // Postgres: one array parameter, as `in`.
        return this.dialect === "postgres"
          ? sql`NOT (${col(t.column)} = ANY(${sql.param([...t.values])}))`
          : sql`${col(t.column)} NOT IN (${this.list(t.values)})`;
      case "overlap": {
        const c = col("ancestors");
        switch (this.dialect) {
          case "postgres":
            // One array parameter, typed by the column (text[] or varchar[]).
            return sql`${c} && ${sql.param([...t.values])}`;
          case "mysql":
            // No CAST(? AS JSON), which MariaDB refuses: a string argument is read as JSON.
            return sql`JSON_OVERLAPS(${c}, ${sql.param(JSON.stringify(t.values))})`;
          default:
            return sql`EXISTS (SELECT 1 FROM json_each(${c}) WHERE value IN (${this.list(t.values)}))`;
        }
      }
      case "tree": {
        const h = this.hierarchy as DrizzleHierarchy;
        // Drizzle has no recursive CTE in a where: the hierarchy's own table
        // and columns, rendered by Drizzle, every value a parameter.
        return sql`${col("parent")} IN (WITH RECURSIVE pontive_tree(id) AS (SELECT ${h.id} FROM ${h.table} WHERE ${this.in(
          h.id,
          t.values,
        )} UNION SELECT ${h.id} FROM ${h.table} JOIN pontive_tree pontive_p ON ${h.parent} = pontive_p.id) SELECT id FROM pontive_tree)`;
      }
    }
  }

  /** Postgres binds the list as one array, `= ANY($1)`, typed by the column; MySQL and SQLite as `IN (?, …)`. */
  private in(c: Column, values: readonly string[]): SQL {
    return this.dialect === "postgres" ? sql`${c} = ANY(${sql.param([...values])})` : sql`${c} IN (${this.list(values)})`;
  }

  private list(values: readonly string[]): SQL {
    return sql.join(
      values.map((v) => sql.param(v)),
      sql.raw(", "),
    );
  }
}

/** The column's database, from its class's entity kind (what `is(col, PgColumn)` compares), without loading every dialect's module. */
function dialectOf(c: Column): Dialect | undefined {
  for (let cls = Object.getPrototypeOf(c)?.constructor; cls; cls = Object.getPrototypeOf(cls)) {
    if (Object.hasOwn(cls, entityKind)) {
      const kind = (cls as Record<symbol, unknown>)[entityKind];
      if (typeof kind === "string" && Object.hasOwn(KINDS, kind)) return KINDS[kind];
    }
  }
  return undefined;
}

/** Postgres returns a boolean, MySQL and SQLite 1 or 0 (or a bigint, or text, by driver). */
function toBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === 1n || value === "1" || value === "t" || value === "true";
}
