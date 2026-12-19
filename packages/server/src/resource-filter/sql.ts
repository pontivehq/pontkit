/**
 * A resource filter as SQL for Postgres, MySQL and SQLite (pontive-spec 60
 * D13, *WP4's design*). One call gives the `WHERE` expression and the action
 * columns with their parameters in query order, so the two can never be
 * bound out of order. Every value from the answer is a parameter; column and
 * table names come only from the caller's options. Byte for byte what the
 * Python and Go SDKs render, which the shared corpus checks.
 */
import type { ResourceFilter } from "./filter";
import { checkLayout, isConstant, mappedColumns, option, planFilter, type Term } from "./plan";

export type SqlDialect = "postgres" | "mysql" | "sqlite";

/** Where the copy keeps what a filter matches; each a column expression such as `d.org_id`. */
export interface SqlColumns {
  /** The row's id: its Pontive id, or its external id where the copy names resources by one. */
  id?: string;
  /** The row's organization: its Pontive id or its external id; `NULL` for the instance's own rows. */
  organization?: string;
  /** The row's ancestors, root side first, as an array (`text[]` in Postgres, a JSON array in MySQL and SQLite). */
  ancestors?: string;
  /** Instead of `ancestors`, with `hierarchy`: the row's parent, which the recursive query walks up from. */
  parent?: string;
}

/** For a copy that keeps only parents: the one table holding the resources rows sit below, all of one type. */
export interface SqlHierarchy {
  /** The table, as `folders`. */
  table: string;
  /** Its id column, as `id`. */
  id: string;
  /** Its parent column, as `parent_id`. */
  parent: string;
  /** The type of its rows, as `folder`: a subtree of another type cannot be walked and throws `unmapped_type`. */
  type: string;
}

export interface ToSqlOptions {
  /** Required: the placeholders and functions differ. */
  dialect: SqlDialect;
  columns: SqlColumns;
  /** With `columns.parent`: the table the recursive query walks. */
  hierarchy?: SqlHierarchy;
  /** Each of the answer's `more_actions` wanted as a boolean column, by its column alias: `{ "doc:update": "can_update" }`. */
  actions?: Readonly<Record<string, string>>;
  /** Postgres: the first placeholder's number, after the caller's own (default 1). */
  paramStart?: number;
  /** Postgres: one placeholder per value instead of one array per list, for drivers that bind no arrays. */
  expandLists?: boolean;
}

/**
 * `select`: the action columns (`""` without actions); `where`: the asked
 * action's condition; `params`: their values in the order
 * `SELECT …, {select} FROM … WHERE {where}` uses them.
 */
export interface SqlFragments {
  select: string;
  where: string;
  params: unknown[];
}

const DIALECTS: ReadonlySet<string> = new Set(["postgres", "mysql", "sqlite"]);
const COLUMN_KEYS: ReadonlySet<string> = new Set(["id", "organization", "ancestors", "parent"]);
const HIERARCHY_KEYS = ["table", "id", "parent", "type"] as const;
const OPTION_KEYS: ReadonlySet<string> = new Set(["dialect", "columns", "hierarchy", "actions", "paramStart", "expandLists"]);

export function renderSql(filter: ResourceFilter, options: ToSqlOptions): SqlFragments {
  const o = checkOptions(options);
  const plan = planFilter(filter, { mapped: mappedColumns(o.columns), hierarchyType: o.hierarchy?.type }, o.actions);

  const b = new Builder(o);
  // A flag is true or false, never NULL: a NULL organization or ancestors
  // column makes a condition NULL, which a WHERE reads as false but a column
  // would carry as NULL.
  const select = plan.actions
    .map(({ alias, term }) => `${isConstant(term) ? b.render(term) : `${b.render(term)} IS TRUE`} AS ${alias}`)
    .join(", ");
  const where = b.render(plan.where);
  return { select, where, params: b.params };
}

function checkOptions(options: ToSqlOptions): ToSqlOptions {
  if (typeof options !== "object" || options === null) throw option("options", "options are required");
  for (const key of Object.keys(options)) if (!OPTION_KEYS.has(key)) throw option(key, `unknown option ${key}`);
  if (!DIALECTS.has(options.dialect)) throw option("dialect", "dialect is postgres, mysql or sqlite");

  const columns = options.columns;
  if (typeof columns !== "object" || columns === null) throw option("columns", "columns are required");
  for (const [key, value] of Object.entries(columns)) {
    if (!COLUMN_KEYS.has(key)) throw option(`columns.${key}`, `unknown column ${key}`);
    if (value !== undefined && (typeof value !== "string" || value === "")) throw option(`columns.${key}`, `columns.${key} is not a column`);
  }

  if (options.hierarchy !== undefined) {
    const h = options.hierarchy;
    if (typeof h !== "object" || h === null) throw option("hierarchy", "hierarchy is not an object");
    for (const key of Object.keys(h)) {
      if (!(HIERARCHY_KEYS as readonly string[]).includes(key)) throw option(`hierarchy.${key}`, `unknown hierarchy field ${key}`);
    }
    for (const key of HIERARCHY_KEYS) {
      if (typeof h[key] !== "string" || h[key] === "") throw option(`hierarchy.${key}`, `hierarchy.${key} is required`);
    }
  }
  checkLayout(mappedColumns(columns), options.hierarchy !== undefined);

  if (options.paramStart !== undefined) {
    if (options.dialect !== "postgres") throw option("paramStart", "paramStart numbers Postgres placeholders only");
    if (!Number.isInteger(options.paramStart) || options.paramStart < 1) throw option("paramStart", "paramStart is a whole number from 1");
  }
  if (options.expandLists !== undefined) {
    if (options.dialect !== "postgres") throw option("expandLists", "expandLists is for Postgres; MySQL and SQLite always expand");
    if (typeof options.expandLists !== "boolean") throw option("expandLists", "expandLists is a boolean");
  }
  if (options.actions !== undefined && (typeof options.actions !== "object" || options.actions === null)) {
    throw option("actions", "actions maps each action to its column alias");
  }
  return options;
}

class Builder {
  readonly params: unknown[] = [];
  private next: number;
  private readonly arrays: boolean;

  constructor(private readonly o: ToSqlOptions) {
    this.next = o.paramStart ?? 1;
    this.arrays = o.dialect === "postgres" && !o.expandLists;
  }

  /** A term as SQL: `or` and `and` in parentheses, every value a parameter. */
  render(t: Term): string {
    const { columns } = this.o;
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
        return `${columns[t.column]} IS NULL`;
      case "isNotNull":
        return `${columns[t.column]} IS NOT NULL`;
      case "in":
        return this.in(columns[t.column] as string, t.values);
      case "notIn":
        return this.notIn(columns[t.column] as string, t.values);
      case "overlap":
        return this.overlap(columns.ancestors as string, t.values);
      case "tree":
        return this.tree(columns.parent as string, this.o.hierarchy as SqlHierarchy, t.values);
    }
  }

  private placeholder(value: unknown): string {
    this.params.push(value);
    return this.o.dialect === "postgres" ? `$${this.next++}` : "?";
  }

  private each(values: readonly string[]): string {
    return values.map((v) => this.placeholder(v)).join(", ");
  }

  private in(col: string, values: readonly string[]): string {
    return this.arrays ? `${col} = ANY(${this.placeholder([...values])})` : `${col} IN (${this.each(values)})`;
  }

  private notIn(col: string, values: readonly string[]): string {
    return this.arrays ? `NOT (${col} = ANY(${this.placeholder([...values])}))` : `${col} NOT IN (${this.each(values)})`;
  }

  private overlap(col: string, values: readonly string[]): string {
    switch (this.o.dialect) {
      case "postgres":
        // One array parameter, typed by the column, so a varchar[] column works
        // as a text[] one does; spelled out, ARRAY[...] needs a text[] column.
        return this.arrays ? `${col} && ${this.placeholder([...values])}` : `${col} && ARRAY[${this.each(values)}]::text[]`;
      case "mysql":
        // A string argument is read as JSON; MariaDB refuses CAST(? AS JSON).
        return `JSON_OVERLAPS(${col}, ${this.placeholder(JSON.stringify(values))})`;
      case "sqlite":
        return `EXISTS (SELECT 1 FROM json_each(${col}) WHERE value IN (${this.each(values)}))`;
    }
  }

  private tree(parent: string, h: SqlHierarchy, values: readonly string[]): string {
    const anchors = this.in(`t.${h.id}`, values);
    return (
      `${parent} IN (WITH RECURSIVE pontive_tree(id) AS (` +
      `SELECT t.${h.id} FROM ${h.table} t WHERE ${anchors} ` +
      `UNION SELECT t.${h.id} FROM ${h.table} t JOIN pontive_tree p ON t.${h.parent} = p.id` +
      `) SELECT id FROM pontive_tree)`
    );
  }
}
