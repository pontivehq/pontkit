/**
 * A resource filter as SQL for Postgres, MySQL and SQLite (pontive-spec 60
 * D13, *WP4's design*). One call gives the `WHERE` expression and the action
 * columns with their parameters in query order, so the two can never be
 * bound out of order. Every value from the answer is a parameter; column and
 * table names come only from the caller's options. Byte for byte what the
 * Python and Go SDKs render, which the shared corpus checks.
 */
import { ResourceFilterError } from "./errors";
import { plainValue, subtreeValue, type ActionFilter, type ResourceFilter } from "./filter";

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
  const actions = Object.entries(o.actions ?? {}).map(([name, alias]) => {
    if (typeof alias !== "string" || alias === "") throw option(`actions.${name}`, "an action's column alias is required");
    return [filter.action(name), alias] as const;
  });

  // Every filter's columns are checked before any is rendered.
  for (const [af] of actions) checkColumns(af, o);
  checkColumns(filter, o);

  const b = new Builder(o);
  const select = actions.map(([af, alias]) => `${b.expression(af)} AS ${alias}`).join(", ");
  const where = b.expression(filter);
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
    if (columns.ancestors !== undefined) throw option("hierarchy", "columns.ancestors and hierarchy are two ways to match subtrees: give one");
    if (columns.parent === undefined) throw new ResourceFilterError("missing_column", "columns.parent", "hierarchy walks up from columns.parent");
  } else if (columns.parent !== undefined) {
    throw option("hierarchy", "columns.parent needs the hierarchy table it walks");
  }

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

/** The columns `f` needs, refused before anything is rendered: a condition is never dropped. */
function checkColumns(f: ActionFilter, o: ToSqlOptions): void {
  const c = f.conditions;
  const needs = (key: keyof SqlColumns, why: string) => {
    if (o.columns[key] === undefined) throw new ResourceFilterError("missing_column", `columns.${key}`, `${why} needs columns.${key}`);
  };
  if (f.kind === "none") return;
  if (f.kind === "all") {
    if (f.suspended_organizations.length > 0) needs("organization", "excluding suspended organizations");
    return;
  }
  if (c.any_organization) needs("organization", "any_organization");
  if (c.organizations.length > 0) needs("organization", "organizations");
  if (c.subtrees.length > 0) {
    if (o.hierarchy) {
      for (const [i, e] of c.subtrees.entries()) {
        if (e.type !== o.hierarchy.type) {
          throw new ResourceFilterError("unmapped_type", `conditions.subtrees[${i}]`, `a ${e.type} subtree is not in the ${o.hierarchy.type} hierarchy`);
        }
      }
    } else {
      needs("ancestors", "subtrees");
    }
  }
  if (c.resources.length > 0 || c.subtrees.some((e) => e.include_self)) needs("id", "resources");
}

class Builder {
  readonly params: unknown[] = [];
  private next: number;
  private readonly arrays: boolean;

  constructor(private readonly o: ToSqlOptions) {
    this.next = o.paramStart ?? 1;
    this.arrays = o.dialect === "postgres" && !o.expandLists;
  }

  expression(f: ActionFilter): string {
    const { columns } = this.o;
    const suspended = f.suspended_organizations.map(plainValue);
    const org = columns.organization as string;

    if (f.kind === "none") return "(1=0)";
    if (f.kind === "all") return suspended.length === 0 ? "(1=1)" : `(${org} IS NULL OR ${this.notIn(org, suspended)})`;

    const c = f.conditions;
    const terms: string[] = [];
    if (c.any_organization) {
      terms.push(suspended.length === 0 ? `${org} IS NOT NULL` : `(${org} IS NOT NULL AND ${this.notIn(org, suspended)})`);
    }
    if (c.organizations.length > 0) terms.push(this.in(org, c.organizations.map(plainValue)));
    if (c.subtrees.length > 0) {
      terms.push(
        this.o.hierarchy
          ? this.tree(columns.parent as string, this.o.hierarchy, c.subtrees.map(plainValue))
          : this.overlap(columns.ancestors as string, c.subtrees.map(subtreeValue)),
      );
    }
    const ids = [...new Set([...c.resources.map(plainValue), ...c.subtrees.filter((e) => e.include_self).map(plainValue)])];
    if (ids.length > 0) terms.push(this.in(columns.id as string, ids));
    return terms.length === 0 ? "(1=0)" : `(${terms.join(" OR ")})`;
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
        return this.arrays ? `${col} && ${this.placeholder([...values])}::text[]` : `${col} && ARRAY[${this.each(values)}]::text[]`;
      case "mysql":
        return `JSON_OVERLAPS(${col}, CAST(${this.placeholder(JSON.stringify(values))} AS JSON))`;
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

function option(field: string, message: string): ResourceFilterError {
  return new ResourceFilterError("invalid_option", field, message);
}
