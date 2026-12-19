/**
 * `@pontive/server/drizzle`: a resource filter as Drizzle `SQL`, a `where`
 * and one boolean column per action (pontive-spec 60 D13). The only entry
 * that imports `drizzle-orm`, an optional peer dependency.
 *
 * ```ts
 * import { and } from "drizzle-orm";
 * import { toDrizzle } from "@pontive/server/drizzle";
 *
 * const filter = await pontive.authz.filter({ subject, action: "doc:read", resource: { type: "doc" }, context: { more_actions: ["doc:update"] } });
 * const access = toDrizzle(filter, {
 *   columns: { id: docs.id, organization: docs.orgId, ancestors: docs.ancestorIds },
 *   actions: { "doc:update": "canUpdate" },
 * });
 * await db.select({ id: docs.id, ...access.select }).from(docs).where(and(mine, access.where));
 * ```
 */
export { toDrizzle, type DrizzleColumns, type DrizzleFilter, type DrizzleHierarchy, type ToDrizzleOptions } from "./resource-filter/drizzle";
export { ResourceFilterError, type ResourceFilterErrorCode } from "./resource-filter/errors";
