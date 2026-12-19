/**
 * A resource filter as data: the terms every renderer writes, the SQL helper
 * and each ORM adapter alike (pontive-spec 60 D13), with the fail-closed
 * checks they share. A renderer only turns terms into its own syntax; what a
 * filter admits, and what it refuses, is decided here once.
 */
import { ResourceFilterError } from "./errors";
import { plainValue, subtreeValue, type ActionFilter, type ResourceFilter } from "./filter";

/** The four columns a copy may map, under `toSql`'s names. */
export type ColumnKey = "id" | "organization" | "ancestors" | "parent";

export const COLUMN_KEYS: readonly ColumnKey[] = ["id", "organization", "ancestors", "parent"];

/**
 * One condition. `in`, `notIn`, `overlap` and `tree` always carry at least
 * one value: a list that would be empty is never planned.
 */
export type Term =
  | { readonly op: "true" }
  | { readonly op: "false" }
  | { readonly op: "or"; readonly terms: readonly Term[] }
  | { readonly op: "and"; readonly terms: readonly Term[] }
  | { readonly op: "isNull"; readonly column: "organization" }
  | { readonly op: "isNotNull"; readonly column: "organization" }
  | { readonly op: "in"; readonly column: "id" | "organization"; readonly values: readonly string[] }
  /** Never on its own where a NULL row is wanted: `all` plans `isNull OR notIn`. */
  | { readonly op: "notIn"; readonly column: "organization"; readonly values: readonly string[] }
  /** The row's ancestors share at least one value with `values`. */
  | { readonly op: "overlap"; readonly column: "ancestors"; readonly values: readonly string[] }
  /** The row's parent is one of the hierarchy's rows `values` or below one of them. */
  | { readonly op: "tree"; readonly column: "parent"; readonly values: readonly string[] };

/** What the caller mapped: the columns, and the hierarchy's type when subtrees are walked up parents. */
export interface Layout {
  readonly mapped: ReadonlySet<ColumnKey>;
  readonly hierarchyType?: string;
}

/** The asked action's terms and one per requested action, by its alias, in the order given. */
export interface Plan {
  readonly where: Term;
  readonly actions: readonly { readonly name: string; readonly alias: string; readonly term: Term }[];
}

/**
 * Plans `filter` and each of `actions` (`{ "doc:update": "can_update" }`).
 * Every filter's columns are checked before any is planned, so a refusal
 * never leaves half a query behind.
 */
export function planFilter(filter: ResourceFilter, layout: Layout, actions?: Readonly<Record<string, string>>): Plan {
  if (actions !== undefined && (typeof actions !== "object" || actions === null || Array.isArray(actions))) {
    throw option("actions", "actions maps each action to its column alias");
  }
  const pairs = Object.entries(actions ?? {}).map(([name, alias]) => {
    if (typeof alias !== "string" || alias === "") throw option(`actions.${name}`, "an action's column alias is required");
    return { name, alias, filter: filter.action(name) };
  });
  for (const p of pairs) checkColumns(p.filter, layout);
  checkColumns(filter, layout);
  return {
    where: plan(filter, layout),
    actions: pairs.map((p) => ({ name: p.name, alias: p.alias, term: plan(p.filter, layout) })),
  };
}

/** The keys of `columns` given a value. */
export function mappedColumns(columns: object): Set<ColumnKey> {
  return new Set(Object.entries(columns).flatMap(([key, value]) => (value === undefined ? [] : [key as ColumnKey])));
}

/**
 * The ways `columns` and a hierarchy may be combined: subtrees are matched by
 * `ancestors`, or by `parent` walked up one hierarchy table, never both.
 */
export function checkLayout(mapped: ReadonlySet<ColumnKey>, hierarchy: boolean): void {
  if (hierarchy) {
    if (mapped.has("ancestors")) throw option("hierarchy", "columns.ancestors and hierarchy are two ways to match subtrees: give one");
    if (!mapped.has("parent")) throw new ResourceFilterError("missing_column", "columns.parent", "hierarchy walks up from columns.parent");
  } else if (mapped.has("parent")) {
    throw option("hierarchy", "columns.parent needs the hierarchy table it walks");
  }
}

/** The columns `f` needs, refused before anything is rendered: a condition is never dropped. */
export function checkColumns(f: ActionFilter, layout: Layout): void {
  const c = f.conditions;
  const needs = (key: ColumnKey, why: string) => {
    if (!layout.mapped.has(key)) throw new ResourceFilterError("missing_column", `columns.${key}`, `${why} needs columns.${key}`);
  };
  if (f.kind === "none") return;
  if (f.kind === "all") {
    if (f.suspended_organizations.length > 0) needs("organization", "excluding suspended organizations");
    return;
  }
  if (c.any_organization) needs("organization", "any_organization");
  if (c.organizations.length > 0) needs("organization", "organizations");
  if (c.subtrees.length > 0) {
    if (layout.hierarchyType !== undefined) {
      for (const [i, e] of c.subtrees.entries()) {
        if (e.type !== layout.hierarchyType) {
          throw new ResourceFilterError(
            "unmapped_type",
            `conditions.subtrees[${i}]`,
            `a ${e.type} subtree is not in the ${layout.hierarchyType} hierarchy`,
          );
        }
      }
    } else {
      needs("ancestors", "subtrees");
    }
  }
  if (c.resources.length > 0 || c.subtrees.some((e) => e.include_self)) needs("id", "resources");
}

/** `f`'s terms; its columns must have been checked. */
function plan(f: ActionFilter, layout: Layout): Term {
  const suspended = f.suspended_organizations.map(plainValue);
  if (f.kind === "none") return FALSE;
  if (f.kind === "all") {
    if (suspended.length === 0) return TRUE;
    // NOT IN drops a NULL organization, the instance's own rows, which `all` admits.
    return {
      op: "or",
      terms: [
        { op: "isNull", column: "organization" },
        { op: "notIn", column: "organization", values: suspended },
      ],
    };
  }

  const c = f.conditions;
  const terms: Term[] = [];
  if (c.any_organization) {
    terms.push(
      suspended.length === 0
        ? { op: "isNotNull", column: "organization" }
        : {
            op: "and",
            terms: [
              { op: "isNotNull", column: "organization" },
              { op: "notIn", column: "organization", values: suspended },
            ],
          },
    );
  }
  if (c.organizations.length > 0) terms.push({ op: "in", column: "organization", values: c.organizations.map(plainValue) });
  if (c.subtrees.length > 0) {
    terms.push(
      layout.hierarchyType !== undefined
        ? { op: "tree", column: "parent", values: c.subtrees.map(plainValue) }
        : { op: "overlap", column: "ancestors", values: c.subtrees.map(subtreeValue) },
    );
  }
  const ids = [...new Set([...c.resources.map(plainValue), ...c.subtrees.filter((e) => e.include_self).map(plainValue)])];
  if (ids.length > 0) terms.push({ op: "in", column: "id", values: ids });
  return terms.length === 0 ? FALSE : { op: "or", terms };
}

const TRUE: Term = { op: "true" };
const FALSE: Term = { op: "false" };

/** `true` or `false`: a constant, which an action column keeps as it is. */
export function isConstant(t: Term): boolean {
  return t.op === "true" || t.op === "false";
}

/** Whether `t` uses `op` anywhere. */
export function uses(t: Term, op: Term["op"]): boolean {
  return t.op === op || ((t.op === "or" || t.op === "and") && t.terms.some((x) => uses(x, op)));
}

/** The keys of `value`, each refused unless in `allowed`. */
export function checkKeys(value: object, allowed: readonly string[], path: string, what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw option(path ? `${path}.${key}` : key, `unknown ${what} ${key}`);
  }
}

/** A plain object, or `invalid_option` on `field`. */
export function checkObject(value: unknown, field: string, message: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw option(field, message);
}

export function option(field: string, message: string): ResourceFilterError {
  return new ResourceFilterError("invalid_option", field, message);
}
