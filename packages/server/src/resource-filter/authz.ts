import type { RequestOptions } from "../management/core";
import { PontiveAPIError } from "../management/errors";
import { Authz as GeneratedAuthz } from "../management/generated/namespaces";
import type { ResourceFilterRequest } from "../management/generated/types";
import { ResourceFilter } from "./filter";

/** `POST /v1/resource-filters`'s request, whose `action` may also be the permission alone. */
export type FilterRequest = Omit<ResourceFilterRequest, "action"> & { action: string | { name: string } };

export interface FilterOptions extends RequestOptions {
  /**
   * The filter this one replaces, kept up to its answer's `max-age`. Its
   * `ETag` is sent as `If-None-Match`; an unchanged answer, `304`, returns
   * `previous` itself.
   */
  previous?: ResourceFilter;
}

/**
 * The authz namespace: the generated AuthZEN decisions and searches, and
 * `filter`, a resource filter for the caller's own copy of its organizations
 * and resources (pontive-spec 60).
 */
export class Authz extends GeneratedAuthz {
  /**
   * Which rows of `resource.type` the subject may do `action` on, as a
   * {@link ResourceFilter} to apply to the caller's own copy: `toSql` for
   * Postgres, MySQL or SQLite, `explain` for a row. A filter decides what a
   * list, a search or a retrieval shows; opening, changing, deleting,
   * sharing or exporting a row, and any tool an agent calls on one, takes a
   * live check.
   *
   * ```ts
   * const filter = await pontive.authz.filter({
   *   subject: { type: "user", id: userId },
   *   action: "doc:read",
   *   resource: { type: "doc" },
   * })
   * const { where, params } = filter.toSql({
   *   dialect: "postgres",
   *   columns: { id: "d.id", organization: "d.org_id", ancestors: "d.ancestor_ids" },
   * })
   * ```
   */
  async filter(request: FilterRequest, options?: FilterOptions): Promise<ResourceFilter> {
    const { previous, ...requestOptions } = options ?? {};
    const body: ResourceFilterRequest = {
      ...request,
      action: typeof request.action === "string" ? { name: request.action } : request.action,
    };
    try {
      const { data, response } = await this.createResourceFilter(
        body,
        previous?.etag ? { if_none_match: previous.etag } : undefined,
        requestOptions,
      ).withResponse();
      return ResourceFilter.from(data, { etag: response.headers.get("etag") ?? undefined });
    } catch (err) {
      if (previous && err instanceof PontiveAPIError && err.status === 304) return previous;
      throw err;
    }
  }
}
