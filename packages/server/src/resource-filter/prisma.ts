/**
 * A resource filter as a Prisma `where` (pontive-spec 60 D13, *As decided,
 * Prisma's gaps*). Plain objects: nothing here imports Prisma, at runtime or
 * in its types, so any Prisma version's client takes them.
 *
 * A Prisma where carries no database, so the caller names its `provider`.
 * Prisma cannot write three things the SQL helper can, and each is refused,
 * never approximated: the recursive form (`hierarchy`), action columns (here
 * `flags(row)`, `explain`'s rule on the fetched row), and on SQLite a JSON
 * ancestors column (Prisma's SQLite Json filter has no array match).
 */
import { ResourceFilterError } from "./errors";
import type { ExplainRow, ResourceFilter } from "./filter";
import { checkKeys, checkObject, option, planFilter, uses, type ColumnKey, type Term } from "./plan";

/** The datasource provider of the Prisma schema. */
export type PrismaProvider = "postgresql" | "mysql" | "sqlite";

/** The model's field names (not the database's column names) holding what a filter matches. */
export interface PrismaColumns {
  /** The row's id: its Pontive id, or its external id where the copy names resources by one. */
  id?: string;
  /** The row's organization: its Pontive id or its external id; null for the instance's own rows. */
  organization?: string;
  /**
   * The row's ancestors, root side first: a `String[]` on PostgreSQL, a `Json`
   * array on MySQL. Not on SQLite, where only a filter needing no ancestors
   * can be written.
   */
  ancestors?: string;
}

export interface ToPrismaOptions<Alias extends string = never> {
  /** Required: how the ancestors are matched differs. */
  provider: PrismaProvider;
  columns: PrismaColumns;
  /** Each of the answer's `more_actions` wanted as a flag, by its key on the row: `{ "doc:update": "canUpdate" }`. */
  actions?: Readonly<Record<string, Alias>>;
}

/** A Prisma where input, as `findMany({ where })` and `AND: [...]` take it. */
export type PrismaWhere = { [field: string]: unknown };

export interface PrismaFilter<Alias extends string = never> {
  /** The rows the asked action admits: AND it with your own conditions. */
  where: PrismaWhere;
  /**
   * Each of `actions` for one fetched row, true or false: `explain`'s rule on
   * the row's mapped fields, so the query must select them. A field a
   * condition needs and the row lacks throws `missing_column`, never false.
   */
  flags(row: object): { [K in Alias]: boolean };
}

const PROVIDERS: readonly string[] = ["postgresql", "mysql", "sqlite"];
const OPTION_KEYS: readonly string[] = ["provider", "columns", "actions"];
const COLUMN_KEYS: readonly ColumnKey[] = ["id", "organization", "ancestors"];
const NO_WALK =
  "Prisma's where cannot walk a parent column: keep ancestor ids (columns.ancestors), or use filter.toSql with prisma.$queryRaw";

/**
 * The filter as a Prisma `where`, and `flags(row)` for the action columns:
 *
 * ```ts
 * const access = toPrisma(filter, {
 *   provider: "postgresql",
 *   columns: { id: "id", organization: "orgId", ancestors: "ancestorIds" },
 *   actions: { "doc:update": "canUpdate" },
 * });
 * const rows = await prisma.doc.findMany({ where: { AND: [{ title: { contains: q } }, access.where] } });
 * const shown = rows.map((row) => ({ ...row, ...access.flags(row) }));
 * ```
 *
 * Throws {@link ResourceFilterError} when the filter cannot be written: a
 * condition whose field is not mapped (`missing_column`), `hierarchy` or a
 * SQLite filter needing ancestors (`invalid_option`).
 */
export function toPrisma<Alias extends string = never>(filter: ResourceFilter, options: ToPrismaOptions<Alias>): PrismaFilter<Alias> {
  checkObject(options, "options", "options are required");
  if ("hierarchy" in options) throw option("hierarchy", NO_WALK);
  checkKeys(options, OPTION_KEYS, "", "option");
  if (!PROVIDERS.includes(options.provider)) throw option("provider", "provider is postgresql, mysql or sqlite");
  const provider = options.provider;

  checkObject(options.columns, "columns", "columns are required");
  const columns = options.columns as Record<string, unknown>;
  if ("parent" in columns) throw option("columns.parent", NO_WALK);
  checkKeys(columns, COLUMN_KEYS, "columns", "column");
  const fields: Partial<Record<ColumnKey, string>> = {};
  for (const key of COLUMN_KEYS) {
    const value = columns[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "") throw option(`columns.${key}`, `columns.${key} is not a field name`);
    fields[key] = value;
  }

  const plan = planFilter(filter, { mapped: new Set(Object.keys(fields) as ColumnKey[]) }, options.actions);
  if (provider === "sqlite" && uses(plan.where, "overlap")) {
    throw option(
      "columns.ancestors",
      "Prisma's SQLite Json filter has no array match, so subtrees cannot be written: use filter.toSql with prisma.$queryRaw",
    );
  }

  const where = render(plan.where, provider, fields);
  const flagged = plan.actions.map(({ name, alias }) => ({ name, alias }));

  return {
    where,
    flags(row: object) {
      const values = explainRow(row, fields);
      const out: Record<string, boolean> = {};
      for (const { name, alias } of flagged) {
        try {
          out[alias] = filter.explain(values, name) !== null;
        } catch (err) {
          if (err instanceof ResourceFilterError && err.code === "missing_column") {
            const key = err.field as ColumnKey;
            throw new ResourceFilterError(
              "missing_column",
              `columns.${key}`,
              `flags need the row's ${fields[key]} (columns.${key}): select it`,
            );
          }
          throw err;
        }
      }
      return out as { [K in Alias]: boolean };
    },
  };
}

function render(t: Term, provider: PrismaProvider, fields: Partial<Record<ColumnKey, string>>): PrismaWhere {
  const field = (key: ColumnKey) => fields[key] as string;
  switch (t.op) {
    case "true":
      return {};
    case "false": {
      // Not `{ OR: [] }`, which Prisma reads as false on its own but drops
      // inside an AND, the caller's own conditions, and then matches every row.
      const key = fields.id ?? fields.organization;
      if (key === undefined) {
        throw new ResourceFilterError("missing_column", "columns.id", "Prisma writes no row as { <id field>: { in: [] } }: give columns.id");
      }
      return { [key]: { in: [] } };
    }
    case "or":
      return { OR: t.terms.map((x) => render(x, provider, fields)) };
    case "and":
      return { AND: t.terms.map((x) => render(x, provider, fields)) };
    case "isNull":
      return { [field(t.column)]: null };
    case "isNotNull":
      return { [field(t.column)]: { not: null } };
    case "in":
      return { [field(t.column)]: { in: [...t.values] } };
    case "notIn":
      // Planned only beside its column's NULL case (`isNull OR notIn`), as a
      // bare notIn drops NULL rows.
      return { [field(t.column)]: { notIn: [...t.values] } };
    case "overlap":
      if (provider === "postgresql") return { [field("ancestors")]: { hasSome: [...t.values] } };
      // MySQL: JSON_CONTAINS per value, exact as JSON is.
      return { OR: t.values.map((v) => ({ [field("ancestors")]: { array_contains: [v] } })) };
    case "tree":
      // Refused with `hierarchy`; never planned here.
      throw option("hierarchy", NO_WALK);
  }
}

/** The row's mapped values under `explain`'s names; a field the row lacks is left out, for `explain` to refuse if a condition needs it. */
function explainRow(row: object, fields: Partial<Record<ColumnKey, string>>): ExplainRow {
  checkObject(row, "row", "flags take a fetched row");
  const values = row as Record<string, unknown>;
  const out: { -readonly [K in keyof ExplainRow]: ExplainRow[K] } = {};
  if (fields.id !== undefined && values[fields.id] !== undefined) out.id = values[fields.id] as ExplainRow["id"];
  if (fields.organization !== undefined && values[fields.organization] !== undefined) {
    out.organization = values[fields.organization] as ExplainRow["organization"];
  }
  if (fields.ancestors !== undefined && values[fields.ancestors] !== undefined) {
    const ancestors = values[fields.ancestors];
    if (ancestors !== null && !Array.isArray(ancestors)) {
      // A Json column read back as text would be matched character by character.
      throw option("columns.ancestors", `the row's ${fields.ancestors} is not a list of ids`);
    }
    out.ancestors = ancestors as ExplainRow["ancestors"];
  }
  return out;
}
