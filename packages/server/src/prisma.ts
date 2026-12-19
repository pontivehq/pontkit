/**
 * `@pontive/server/prisma`: a resource filter as a Prisma `where`, with the
 * action columns as `flags(row)` (pontive-spec 60 D13). Imports nothing from
 * Prisma: the where is plain objects any Prisma client takes.
 *
 * ```ts
 * import { toPrisma } from "@pontive/server/prisma";
 *
 * const filter = await pontive.authz.filter({ subject, action: "doc:read", resource: { type: "doc" }, context: { more_actions: ["doc:update"] } });
 * const access = toPrisma(filter, {
 *   provider: "postgresql",
 *   columns: { id: "id", organization: "orgId", ancestors: "ancestorIds" },
 *   actions: { "doc:update": "canUpdate" },
 * });
 * const rows = await prisma.doc.findMany({ where: { AND: [{ title: { contains: q } }, access.where] } });
 * const shown = rows.map((row) => ({ ...row, ...access.flags(row) }));
 * ```
 */
export { toPrisma, type PrismaColumns, type PrismaFilter, type PrismaProvider, type PrismaWhere, type ToPrismaOptions } from "./resource-filter/prisma";
export { ResourceFilterError, type ResourceFilterErrorCode } from "./resource-filter/errors";
