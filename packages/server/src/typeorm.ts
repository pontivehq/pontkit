/**
 * `@pontive/server/typeorm`: a resource filter for a TypeORM query builder,
 * a `where` with its named parameters and one boolean expression per action
 * (pontive-spec 60 D13). TypeORM 0.3.20 and later, and 1.x; it imports
 * TypeORM's types only.
 *
 * ```ts
 * import { toTypeOrm } from "@pontive/server/typeorm";
 *
 * const filter = await pontive.authz.filter({ subject, action: "doc:read", resource: { type: "doc" }, context: { more_actions: ["doc:update"] } });
 * const access = toTypeOrm(filter, {
 *   dataSource,
 *   columns: { id: "d.id", organization: "d.orgId", ancestors: "d.ancestorIds" },
 *   actions: { "doc:update": "can_update" },
 * });
 * const qb = dataSource.getRepository(Doc).createQueryBuilder("d").andWhere(access.where, access.parameters);
 * for (const [alias, expression] of Object.entries(access.select)) qb.addSelect(expression, alias);
 * const rows = await qb.getRawMany();
 * ```
 */
export {
  toTypeOrm,
  type ToTypeOrmOptions,
  type TypeOrmColumns,
  type TypeOrmFilter,
  type TypeOrmHierarchy,
} from "./resource-filter/typeorm";
export { ResourceFilterError, type ResourceFilterErrorCode } from "./resource-filter/errors";
