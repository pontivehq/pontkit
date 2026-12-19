/**
 * A resource filter (pontive-spec 60): which rows of a type a subject may act
 * on, as conditions on the customer's own copy of its organizations and
 * resources, never a list of rows. `pontive.authz.filter()` asks for one;
 * {@link ResourceFilter.from} takes an answer already in hand. `toSql` turns
 * it into a `WHERE` clause and action columns, `explain` says why a row is
 * admitted.
 *
 * Parsing fails closed: a `kind` or a field this SDK does not know throws,
 * so a later addition to the answer is never read as a wider grant.
 */
import { ResourceFilterError } from "./errors";
import { renderSql, type SqlFragments, type ToSqlOptions } from "./sql";

/** `all`: every row of the type; `none`: no row; `conditional`: the rows the conditions admit. */
export type ResourceFilterKind = "all" | "none" | "conditional";

/**
 * One anchor of a filter, named by its Pontive `id` or by its `external_id`
 * (one of the two, as the request's `identify_by` asked).
 */
export interface ResourceFilterEntry {
  readonly type: string;
  readonly id?: string;
  readonly external_id?: string;
  /** On a subtree: whether the anchor itself is admitted, which it only is when it is a row of the type asked for. */
  readonly include_self?: boolean;
  /** The roles held at the anchor that put it in the filter. */
  readonly roles?: readonly string[];
}

export interface ResourceFilterConditions {
  /** Rows belonging to one of these organizations; for type `org`, the organizations themselves. */
  readonly organizations: readonly ResourceFilterEntry[];
  /** Rows below one of these resources at any depth, and the resource itself where `include_self`. */
  readonly subtrees: readonly ResourceFilterEntry[];
  /** These rows, and nothing below them. */
  readonly resources: readonly ResourceFilterEntry[];
  /** Rows belonging to any organization, none of the instance's own. */
  readonly any_organization: boolean;
}

/** A row of the copy, under the names `toSql`'s `columns` use. */
export interface ExplainRow {
  readonly id?: string | number | null;
  readonly organization?: string | number | null;
  /** The row's ancestors, root side first: Pontive ids, or `type:external_id` where the copy names resources by external id. */
  readonly ancestors?: readonly string[] | null;
}

/** Why a row is admitted: the condition, and for an entry, the entry with its roles. */
export type Explanation =
  | { readonly matched: "all" }
  | { readonly matched: "any_organization" }
  | { readonly matched: "organization" | "subtree" | "resource"; readonly entry: ResourceFilterEntry };

const KINDS: ReadonlySet<string> = new Set(["all", "none", "conditional"]);
const ACTION_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "conditions",
  "suspended_organizations",
  "via_descendant",
  "missing_external_id",
  "reason",
]);
const ANSWER_FIELDS: ReadonlySet<string> = new Set([...ACTION_FIELDS, "more_actions"]);
const CONDITION_FIELDS: ReadonlySet<string> = new Set(["organizations", "subtrees", "resources", "any_organization"]);
const ENTRY_FIELDS: ReadonlySet<string> = new Set(["type", "id", "external_id", "include_self", "roles"]);

/** The filter for one permission: the asked action's, or one of `more_actions`. */
export class ActionFilter {
  readonly kind: ResourceFilterKind;
  readonly conditions: ResourceFilterConditions;
  /** With `all` or `any_organization`: the suspended organizations, whose rows never match. */
  readonly suspended_organizations: readonly ResourceFilterEntry[];
  /** With `include_ancestors`: rows above what is admitted. They grant nothing and never enter the SQL. */
  readonly via_descendant: readonly ResourceFilterEntry[];
  /** With `identify_by` `external_id`: how many entries had none and were left out. */
  readonly missing_external_id: number;
  /** With `none`, why: `principal_inactive` or `delegation_inactive`. */
  readonly reason?: string;

  /** @internal */
  constructor(raw: unknown, path: string, fields: ReadonlySet<string>) {
    const obj = object(raw, path || "answer");
    for (const key of Object.keys(obj)) {
      if (!fields.has(key)) throw new ResourceFilterError("unknown_field", join(path, key), `unknown field ${join(path, key)}`);
    }

    const kind = obj.kind;
    if (typeof kind !== "string") throw invalid(join(path, "kind"), "kind is required");
    if (!KINDS.has(kind)) throw new ResourceFilterError("unknown_kind", join(path, "kind"), `unknown kind "${kind}"`);
    this.kind = kind as ResourceFilterKind;

    this.conditions = conditions(obj.conditions, join(path, "conditions"));
    this.suspended_organizations = entries(obj.suspended_organizations, join(path, "suspended_organizations"), false);
    this.via_descendant = entries(obj.via_descendant, join(path, "via_descendant"), false);

    const missing = obj.missing_external_id ?? 0;
    if (typeof missing !== "number" || !Number.isInteger(missing) || missing < 0) {
      throw invalid(join(path, "missing_external_id"), "missing_external_id is not a count");
    }
    this.missing_external_id = missing;

    if (obj.reason !== undefined && obj.reason !== null) {
      if (typeof obj.reason !== "string") throw invalid(join(path, "reason"), "reason is not a string");
      this.reason = obj.reason;
    }

    const c = this.conditions;
    const any = c.any_organization || c.organizations.length + c.subtrees.length + c.resources.length > 0;
    if (this.kind !== "conditional" && any) {
      throw invalid(join(path, "conditions"), `a filter of kind ${this.kind} has conditions`);
    }
  }

  /**
   * Which condition admits `row`, or `null` if none does. The row's values
   * are under `toSql`'s column names; a condition the filter holds needs its
   * value (`organization`, `ancestors`, `id`), or this throws
   * `missing_column`. Why a row is *not* admitted is `POST /v1/authz/explain`
   * for that row.
   */
  explain(row: ExplainRow): Explanation | null {
    const need = (key: keyof ExplainRow) => {
      if (row[key] === undefined) throw new ResourceFilterError("missing_column", key, `explain needs the row's ${key}`);
    };
    if (typeof (row.ancestors as unknown) === "string") {
      // A JSON array read back as text would be matched character by character.
      throw new ResourceFilterError("invalid_option", "ancestors", "the row's ancestors is a list of ids, not a string");
    }
    const c = this.conditions;
    const suspended = new Set(this.suspended_organizations.map(plainValue));

    if (this.kind === "none") return null;
    if (this.kind === "all") {
      if (suspended.size === 0) return { matched: "all" };
      need("organization");
      return row.organization !== null && suspended.has(String(row.organization)) ? null : { matched: "all" };
    }

    if (c.any_organization || c.organizations.length > 0) need("organization");
    if (c.subtrees.length > 0) need("ancestors");
    if (c.resources.length > 0 || c.subtrees.some((e) => e.include_self)) need("id");

    const org = row.organization === null || row.organization === undefined ? null : String(row.organization);
    const id = row.id === null || row.id === undefined ? null : String(row.id);
    const ancestors = new Set(row.ancestors ?? []);

    if (c.any_organization && org !== null && !suspended.has(org)) return { matched: "any_organization" };
    for (const entry of c.organizations) if (org !== null && plainValue(entry) === org) return { matched: "organization", entry };
    for (const entry of c.subtrees) {
      if (ancestors.has(subtreeValue(entry)) || (entry.include_self === true && id !== null && plainValue(entry) === id)) {
        return { matched: "subtree", entry };
      }
    }
    for (const entry of c.resources) if (id !== null && plainValue(entry) === id) return { matched: "resource", entry };
    return null;
  }
}

/**
 * A resource filter: the asked action's filter, and one per further action
 * in `more_actions`. `toSql` renders it for Postgres, MySQL or SQLite.
 */
export class ResourceFilter extends ActionFilter {
  /** One filter per further permission asked in `context.more_actions`, by its key. */
  readonly more_actions: Readonly<Record<string, ActionFilter>>;
  /** The answer's `ETag`, for `pontive.authz.filter(request, { previous })` to revalidate with. */
  readonly etag?: string;

  private constructor(raw: unknown, etag: string | undefined) {
    super(raw, "", ANSWER_FIELDS);
    const more = (raw as Record<string, unknown>).more_actions;
    const actions: Record<string, ActionFilter> = {};
    if (more !== undefined && more !== null) {
      for (const [name, filter] of Object.entries(object(more, "more_actions"))) {
        actions[name] = new ActionFilter(filter, `more_actions.${name}`, ACTION_FIELDS);
      }
    }
    this.more_actions = Object.freeze(actions);
    if (etag) this.etag = etag;
  }

  /**
   * A filter from an answer of `POST /v1/resource-filters` already in hand,
   * fetched or cached elsewhere; makes no call. Throws
   * {@link ResourceFilterError} on anything this SDK does not know.
   */
  static from(answer: unknown, meta?: { etag?: string }): ResourceFilter {
    return new ResourceFilter(answer, meta?.etag);
  }

  /** The filter of one of `more_actions`; throws `unknown_action` for any other. */
  action(name: string): ActionFilter {
    const filter = Object.hasOwn(this.more_actions, name) ? this.more_actions[name] : undefined;
    if (!filter) throw new ResourceFilterError("unknown_action", name, `"${name}" is not among the answer's more_actions`);
    return filter;
  }

  /**
   * Why `row` is admitted for the asked action, or for one of
   * `more_actions`; `null` if it is not.
   */
  override explain(row: ExplainRow, action?: string): Explanation | null {
    return action === undefined ? super.explain(row) : this.action(action).explain(row);
  }

  /**
   * The filter as SQL: `where`, a boolean expression for the rows the asked
   * action admits, and `select`, one boolean column per entry of `actions`
   * (`""` without), with `params` in the order a
   * `SELECT …, {select} FROM … WHERE {where}` query uses them. Every value
   * from the answer is a parameter; column names come only from `options`.
   */
  toSql(options: ToSqlOptions): SqlFragments {
    return renderSql(this, options);
  }
}

/** The value a subtree matches in a row's `ancestors`: the Pontive id, or `type:external_id`. */
export function subtreeValue(entry: ResourceFilterEntry): string {
  return entry.id ?? `${entry.type}:${entry.external_id}`;
}

/** The value an entry matches in an id or organization column: its Pontive id or its external id. */
export function plainValue(entry: ResourceFilterEntry): string {
  return (entry.id ?? entry.external_id) as string;
}

function conditions(raw: unknown, path: string): ResourceFilterConditions {
  if (raw === undefined || raw === null) return { organizations: [], subtrees: [], resources: [], any_organization: false };
  const obj = object(raw, path);
  for (const key of Object.keys(obj)) {
    if (!CONDITION_FIELDS.has(key)) throw new ResourceFilterError("unknown_field", join(path, key), `unknown field ${join(path, key)}`);
  }
  const any = obj.any_organization ?? false;
  if (typeof any !== "boolean") throw invalid(join(path, "any_organization"), "any_organization is not a boolean");
  return {
    organizations: entries(obj.organizations, join(path, "organizations"), false),
    subtrees: entries(obj.subtrees, join(path, "subtrees"), true),
    resources: entries(obj.resources, join(path, "resources"), false),
    any_organization: any,
  };
}

function entries(raw: unknown, path: string, subtree: boolean): readonly ResourceFilterEntry[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid(path, `${path} is not a list`);
  return raw.map((item, i) => entry(item, `${path}[${i}]`, subtree));
}

function entry(raw: unknown, path: string, subtree: boolean): ResourceFilterEntry {
  const obj = object(raw, path);
  for (const key of Object.keys(obj)) {
    if (!ENTRY_FIELDS.has(key) || (key === "include_self" && !subtree)) {
      throw new ResourceFilterError("unknown_field", join(path, key), `unknown field ${join(path, key)}`);
    }
  }
  if (typeof obj.type !== "string" || obj.type === "") throw invalid(join(path, "type"), "an entry has no type");
  const id = optionalString(obj.id, join(path, "id"));
  const ext = optionalString(obj.external_id, join(path, "external_id"));
  if ((id === undefined) === (ext === undefined)) {
    throw invalid(path, "an entry is named by exactly one of id and external_id");
  }
  const out: { -readonly [K in keyof ResourceFilterEntry]: ResourceFilterEntry[K] } = { type: obj.type };
  if (id !== undefined) out.id = id;
  if (ext !== undefined) out.external_id = ext;
  if (obj.include_self !== undefined && obj.include_self !== null) {
    if (typeof obj.include_self !== "boolean") throw invalid(join(path, "include_self"), "include_self is not a boolean");
    out.include_self = obj.include_self;
  }
  if (obj.roles !== undefined && obj.roles !== null) {
    if (!Array.isArray(obj.roles) || obj.roles.some((r) => typeof r !== "string")) {
      throw invalid(join(path, "roles"), "roles is not a list of strings");
    }
    out.roles = Object.freeze([...(obj.roles as string[])]);
  }
  return Object.freeze(out);
}

function optionalString(raw: unknown, path: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") throw invalid(path, `${path} is not a string`);
  return raw;
}

function object(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid(path, `${path} is not an object`);
  return raw as Record<string, unknown>;
}

function join(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function invalid(field: string, message: string): ResourceFilterError {
  return new ResourceFilterError("invalid_answer", field, message);
}
