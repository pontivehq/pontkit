/**
 * The Pontive management API client: `new Pontive({ secretKey })`.
 *
 * Exported as `@pontive/server/management`, and `Pontive` from
 * `@pontive/server` too. Server-side only.
 */
export { Pontive, secretKeyRegion, type PontiveOptions } from "./client";
export { APIPromise, Page, PagePromise, type RequestOptions } from "./core";
export {
  AuthenticationError,
  BadRequestError,
  ConflictError,
  InternalServerError,
  NotFoundError,
  PermissionDeniedError,
  PontiveAPIError,
  PontiveConnectionError,
  PreconditionFailedError,
  RateLimitError,
  UnprocessableEntityError,
  type ErrorDetail,
} from "./errors";
export type * from "./generated/types";
