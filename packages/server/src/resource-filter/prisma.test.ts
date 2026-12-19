// toPrisma: the where objects it writes, Prisma's fail-open traps, flags(row),
// every refusal, and the corpus through a reading of the where with SQL's
// NULL rules (no Prisma here: the real clients run in
// orms.databases.test.ts, which needs `prisma generate`).
import { describe, expect, it } from "vitest";
import { ResourceFilterError } from "./errors";
import { ResourceFilter } from "./filter";
import { toPrisma, type PrismaProvider, type PrismaWhere } from "./prisma";
import { corpus, expected, flagAliases, outcome, renderRefusals, type CorpusCase, type CorpusOptions } from "./testdata/corpus";

const FIELDS = { id: "id", organization: "orgId", ancestors: "ancestorIds", title: "title" } as const;

const alice = ResourceFilter.from({
  kind: "conditional",
  conditions: {
    organizations: [{ type: "org", external_id: "acct-7" }],
    subtrees: [{ type: "folder", external_id: "fin", include_self: false }, { type: "folder", external_id: "ops" }],
    resources: [{ type: "doc", external_id: "doc-4" }],
  },
  more_actions: {
    "doc:update": { kind: "conditional", conditions: { subtrees: [{ type: "folder", external_id: "fin" }] } },
    "doc:delete": { kind: "none" },
    "doc:share": { kind: "conditional", conditions: { organizations: [{ type: "org", external_id: "acct-7" }] } },
  },
});

const columns = { id: "id", organization: "orgId", ancestors: "ancestorIds" };

function refused(attempt: () => unknown, code: string, field?: string): ResourceFilterError {
  let error: unknown;
  try {
    attempt();
  } catch (err) {
    error = err;
  }
  expect(error, "refused").toBeInstanceOf(ResourceFilterError);
  expect((error as ResourceFilterError).code).toBe(code);
  if (field !== undefined) expect((error as ResourceFilterError).field).toBe(field);
  return error as ResourceFilterError;
}

/**
 * Whether Prisma's where admits `row`, as SQL reads it: a condition on a NULL
 * column is not true (a bare `notIn` drops NULL rows, as Prisma's does), an
 * empty `OR` is false and an empty object true. Throws on any filter the
 * adapter should not write.
 */
function admits(where: PrismaWhere, row: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as PrismaWhere[]).some((w) => admits(w, row));
    if (key === "AND") return (value as PrismaWhere[]).every((w) => admits(w, row));
    const v = row[key];
    if (value === null) return v === null;
    const filter = value as Record<string, unknown>;
    const ops = Object.keys(filter);
    if (ops.length !== 1) throw new Error(`unexpected filter ${JSON.stringify(filter)}`);
    const arg = filter[ops[0]];
    switch (ops[0]) {
      case "not":
        if (arg !== null) throw new Error("not is only ever not: null");
        return v !== null;
      case "in":
        return v !== null && (arg as unknown[]).includes(v);
      case "notIn":
        return v !== null && !(arg as unknown[]).includes(v);
      case "hasSome":
        return Array.isArray(v) && v.some((x) => (arg as unknown[]).includes(x));
      case "array_contains":
        return Array.isArray(v) && (arg as unknown[]).every((x) => v.includes(x));
      default:
        throw new Error(`unexpected operator ${ops[0]}`);
    }
  });
}

/** The corpus's options in Prisma's terms: field names, and the hierarchy as given (which Prisma refuses). */
function prismaOptions(provider: PrismaProvider, o: CorpusOptions) {
  const out: Record<string, unknown> = {
    provider,
    columns: Object.fromEntries(Object.keys(o.columns).map((k) => [k, k === "parent" ? "parentId" : FIELDS[k as keyof typeof FIELDS]])),
  };
  if (o.hierarchy) out.hierarchy = o.hierarchy;
  if (o.actions) out.actions = Object.fromEntries(o.actions);
  return out as never;
}

/** Each `notIn` sits beside its column's NULL case: never bare, where it would drop NULL rows. */
function notInsGuarded(where: PrismaWhere, guard = false): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR" || key === "AND") {
      const list = value as PrismaWhere[];
      const guarded = list.some((w) => Object.values(w).some((v) => v === null || (typeof v === "object" && v !== null && "not" in v)));
      return list.every((w) => notInsGuarded(w, guarded));
    }
    return !(typeof value === "object" && value !== null && "notIn" in value) || guard;
  });
}

describe("toPrisma", () => {
  it("writes the spec's example: hasSome on Postgres, the flags from the row", () => {
    const access = toPrisma(alice, {
      provider: "postgresql",
      columns,
      actions: { "doc:update": "canUpdate", "doc:delete": "canDelete", "doc:share": "canShare" },
    });
    expect(access.where).toEqual({
      OR: [{ orgId: { in: ["acct-7"] } }, { ancestorIds: { hasSome: ["folder:fin", "folder:ops"] } }, { id: { in: ["doc-4"] } }],
    });
    const row = { id: "doc-1", orgId: "acct-9", ancestorIds: ["org:acct-9", "folder:fin"], title: "Q4" };
    const flags: { canUpdate: boolean; canDelete: boolean; canShare: boolean } = access.flags(row);
    expect({ ...row, ...flags }).toEqual({ ...row, canUpdate: true, canDelete: false, canShare: false });
  });

  it("matches MySQL's Json ancestors by array_contains, one value each", () => {
    expect(toPrisma(alice, { provider: "mysql", columns }).where).toEqual({
      OR: [
        { orgId: { in: ["acct-7"] } },
        { OR: [{ ancestorIds: { array_contains: ["folder:fin"] } }, { ancestorIds: { array_contains: ["folder:ops"] } }] },
        { id: { in: ["doc-4"] } },
      ],
    });
  });

  it("writes no row as { id: { in: [] } }, never { OR: [] }, which Prisma drops inside an AND", () => {
    for (const answer of [{ kind: "none" }, { kind: "conditional", conditions: {} }]) {
      const f = ResourceFilter.from(answer);
      expect(toPrisma(f, { provider: "postgresql", columns }).where).toEqual({ id: { in: [] } });
      expect(toPrisma(f, { provider: "sqlite", columns: { organization: "orgId" } }).where).toEqual({ orgId: { in: [] } });
      refused(() => toPrisma(f, { provider: "mysql", columns: { ancestors: "ancestorIds" } }), "missing_column", "columns.id");
    }
    const mine = { title: { in: ["Q4"] } };
    expect(admits({ AND: [mine, toPrisma(ResourceFilter.from({ kind: "none" }), { provider: "mysql", columns }).where] }, { id: "d", title: "Q4" })).toBe(false);
  });

  it("writes every row as {}", () => {
    expect(toPrisma(ResourceFilter.from({ kind: "all" }), { provider: "postgresql", columns: {} }).where).toEqual({});
  });

  it("never writes a bare notIn, which drops the instance's own rows", () => {
    const all = ResourceFilter.from({ kind: "all", suspended_organizations: [{ type: "org", id: "org_s" }] });
    expect(toPrisma(all, { provider: "postgresql", columns }).where).toEqual({ OR: [{ orgId: null }, { orgId: { notIn: ["org_s"] } }] });
    const any = ResourceFilter.from({
      kind: "conditional",
      conditions: { any_organization: true },
      suspended_organizations: [{ type: "org", id: "org_s" }],
    });
    expect(toPrisma(any, { provider: "postgresql", columns }).where).toEqual({
      OR: [{ AND: [{ orgId: { not: null } }, { orgId: { notIn: ["org_s"] } }] }],
    });
    for (const c of corpus.cases.filter((x) => !x.options.hierarchy)) {
      expect(notInsGuarded(toPrisma(ResourceFilter.from(c.answer), prismaOptions("postgresql", c.options)).where), c.name).toBe(true);
    }
  });

  describe("flags(row)", () => {
    const access = toPrisma(alice, { provider: "postgresql", columns, actions: { "doc:update": "canUpdate", "doc:share": "canShare" } });

    it("are true or false, a NULL column false", () => {
      expect(access.flags({ id: "doc-0", orgId: null, ancestorIds: null })).toEqual({ canUpdate: false, canShare: false });
      expect(access.flags({ id: "doc-1", orgId: "acct-7", ancestorIds: ["folder:fin"] })).toEqual({ canUpdate: true, canShare: true });
      expect(toPrisma(alice, { provider: "postgresql", columns }).flags({})).toEqual({});
    });

    it("refuse a row without a field a condition needs, never reading it as false", () => {
      const err = refused(() => access.flags({ id: "doc-1", orgId: "acct-7" }), "missing_column", "columns.ancestors");
      expect(err.message).toContain("ancestorIds");
      refused(() => access.flags({ id: "doc-1", ancestorIds: [] }), "missing_column", "columns.organization");
      // A field no action needs may be left out.
      const share = toPrisma(alice, { provider: "postgresql", columns, actions: { "doc:share": "canShare" } });
      expect(share.flags({ orgId: "acct-7" })).toEqual({ canShare: true });
    });

    it("refuse ancestors that are not a list, as a Json column read back as text", () => {
      refused(() => access.flags({ id: "doc-1", orgId: "acct-7", ancestorIds: '["folder:fin"]' }), "invalid_option", "columns.ancestors");
      refused(() => access.flags({ id: "doc-1", orgId: "acct-7", ancestorIds: { 0: "folder:fin" } }), "invalid_option", "columns.ancestors");
      refused(() => access.flags(null as never), "invalid_option", "row");
    });
  });

  describe("refuses", () => {
    it("a provider it does not write for", () => {
      refused(() => toPrisma(alice, { columns } as never), "invalid_option", "provider");
      for (const provider of ["postgres", "cockroachdb", "sqlserver", "mongodb"]) {
        refused(() => toPrisma(alice, { provider: provider as never, columns }), "invalid_option", "provider");
      }
    });

    it("the recursive form, pointing to toSql or ancestor ids", () => {
      const hierarchy = { table: "folders", id: "id", parent: "parent_id", type: "folder" };
      const err = refused(() => toPrisma(alice, { provider: "postgresql", columns, hierarchy } as never), "invalid_option", "hierarchy");
      expect(err.message).toMatch(/toSql.*\$queryRaw/);
      refused(() => toPrisma(alice, { provider: "postgresql", columns: { id: "id", parent: "parentId" } } as never), "invalid_option", "columns.parent");
    });

    it("SQLite when the where needs the ancestors, and nothing else there", () => {
      const err = refused(() => toPrisma(alice, { provider: "sqlite", columns }), "invalid_option", "columns.ancestors");
      expect(err.message).toMatch(/SQLite/);
      const orgs = ResourceFilter.from({
        kind: "conditional",
        conditions: { organizations: [{ type: "org", external_id: "acct-7" }], resources: [{ type: "doc", external_id: "doc-4" }] },
        more_actions: {
          "doc:update": { kind: "conditional", conditions: { subtrees: [{ type: "folder", external_id: "fin" }] } },
        },
      });
      const access = toPrisma(orgs, { provider: "sqlite", columns, actions: { "doc:update": "canUpdate" } });
      expect(access.where).toEqual({ OR: [{ orgId: { in: ["acct-7"] } }, { id: { in: ["doc-4"] } }] });
      expect(access.flags({ id: "doc-1", orgId: "acct-7", ancestorIds: ["folder:fin"] })).toEqual({ canUpdate: true });
    });

    it("options it does not know", () => {
      refused(() => toPrisma(alice, undefined as never), "invalid_option", "options");
      refused(() => toPrisma(alice, { provider: "postgresql", columns, dialect: "postgres" } as never), "invalid_option", "dialect");
      refused(() => toPrisma(alice, { provider: "postgresql" } as never), "invalid_option", "columns");
      refused(() => toPrisma(alice, { provider: "postgresql", columns: { ...columns, title: "title" } } as never), "invalid_option", "columns.title");
      refused(() => toPrisma(alice, { provider: "postgresql", columns: { ...columns, id: "" } }), "invalid_option", "columns.id");
      refused(() => toPrisma(alice, { provider: "postgresql", columns, actions: { "doc:update": "" } }), "invalid_option", "actions.doc:update");
    });

    it("a condition whose field is not mapped, and an action not asked", () => {
      refused(() => toPrisma(alice, { provider: "postgresql", columns: { id: "id", organization: "orgId" } }), "missing_column", "columns.ancestors");
      refused(() => toPrisma(alice, { provider: "postgresql", columns, actions: { "doc:archive": "canArchive" } }), "unknown_action", "doc:archive");
    });

    for (const r of renderRefusals) {
      // Prisma refuses any hierarchy or parent column before the rest.
      const code = r.options!.hierarchy || r.options!.columns.parent ? "invalid_option" : r.error;
      it(`as the corpus does: ${r.name} (${code})`, () => {
        const provider: PrismaProvider = r.dialect === "postgres" ? "postgresql" : (r.dialect as PrismaProvider);
        refused(() => toPrisma(ResourceFilter.from(r.answer), prismaOptions(provider, r.options!)), code);
      });
    }
  });
});

describe("toPrisma's where on the corpus, read with SQL's NULL rules", () => {
  const needsAncestors = (c: CorpusCase) => {
    const f = ResourceFilter.from(c.answer);
    return f.kind === "conditional" && f.conditions.subtrees.length > 0;
  };

  for (const provider of ["postgresql", "mysql", "sqlite"] as const) {
    for (const c of corpus.cases) {
      it(`${provider}: ${c.name}`, () => {
        const filter = ResourceFilter.from(c.answer);
        if (c.options.hierarchy) {
          refused(() => toPrisma(filter, prismaOptions(provider, c.options)), "invalid_option", "hierarchy");
          return;
        }
        if (provider === "sqlite" && needsAncestors(c)) {
          refused(() => toPrisma(filter, prismaOptions(provider, c.options)), "invalid_option", "columns.ancestors");
          return;
        }
        const access = toPrisma(filter, prismaOptions(provider, c.options) as Parameters<typeof toPrisma<string>>[1]);
        const rows = c.rows
          .map((r) => ({ id: r.id, orgId: r.organization, ancestorIds: r.ancestors }))
          .filter((r) => admits(access.where, r))
          .map((r) => ({ ...r, ...access.flags(r) }));
        expect(outcome(rows, flagAliases(c))).toEqual(expected(c));
      });
    }
  }
});
