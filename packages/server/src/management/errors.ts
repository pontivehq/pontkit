/** One per-field finding of a refusal. */
export interface ErrorDetail {
  field?: string;
  code?: string;
  message?: string;
  path?: string;
  [key: string]: unknown;
}

/**
 * A refusal from the management API: a non-2xx answer, with the API's error
 * envelope. Each status has its own subclass (`NotFoundError`,
 * `RateLimitError`, …); read `code` for the precise reason.
 *
 * ```ts
 * try {
 *   await pontive.organizations.createMember(org, { user_id });
 * } catch (err) {
 *   if (err instanceof PontiveAPIError && err.code === "seat_limit_reached") { … }
 *   else throw err;
 * }
 * ```
 */
export class PontiveAPIError extends Error {
  /** The HTTP status. */
  readonly status: number;
  /** The category: validation_error, authentication_error, authorization_error, not_found, conflict_error, rate_limit_error or internal_error. */
  readonly type?: string;
  /** The machine-readable reason, such as `permission_denied` or `seat_limit_reached`. */
  readonly code?: string;
  /** The request parameter the error is about, when there is one. */
  readonly param?: string;
  /** Documentation about the error, when there is some. */
  readonly docUrl?: string;
  /** Per-field findings, on a refusal that has them. */
  readonly details: ErrorDetail[];
  /** The `X-Request-ID` the API answered with; quote it to support. */
  readonly requestId?: string;
  /** The response's headers. */
  readonly headers: Headers;
  /** The response body as it came (parsed JSON, or text). */
  readonly body: unknown;

  constructor(status: number, headers: Headers, body: unknown) {
    const env = (body as { error?: Record<string, unknown> } | undefined)?.error ?? {};
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
    const code = str(env.code);
    const requestId = headers.get("x-request-id") ?? undefined;
    const message = str(env.message) ?? `HTTP ${status}`;
    super(`pontive: ${status}${code ? ` ${code}` : ""}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
    this.name = new.target.name;
    this.status = status;
    this.type = str(env.type);
    this.code = code;
    this.param = str(env.param);
    this.docUrl = str(env.doc_url);
    this.details = Array.isArray(env.details) ? (env.details as ErrorDetail[]) : [];
    this.requestId = requestId;
    this.headers = headers;
    this.body = body;
  }

  /** The error for a status: its subclass where it has one, and a 409's own subclass by its code. */
  static from(status: number, headers: Headers, body: unknown): PontiveAPIError {
    const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
    const Kind =
      (status === 409 && typeof code === "string" ? CONFLICT_CODE[code] : undefined) ??
      STATUS[status] ??
      (status >= 500 ? InternalServerError : PontiveAPIError);
    return new Kind(status, headers, body);
  }
}

/** 400 */
export class BadRequestError extends PontiveAPIError {}
/** 401: the credential is missing, wrong, expired or for another API. */
export class AuthenticationError extends PontiveAPIError {}
/** 403: the credential may not do this. */
export class PermissionDeniedError extends PontiveAPIError {}
/** 404 */
export class NotFoundError extends PontiveAPIError {}
/** 409 */
export class ConflictError extends PontiveAPIError {}
/**
 * 409 `preview_stale`: a project's upgrade to b2b was sent with a token that is missing, expired
 * or not the current preview's, or whose figures no longer hold. Call
 * `platform.projects.previewUpgrade` again, show its figures, and upgrade with its token.
 */
export class PreviewStaleError extends ConflictError {}
/**
 * 409 `organization_limit_exceeded`: an instance of the project holds more organizations than the
 * workspace's plan allows, which refuses its upgrade to b2b. Change the plan first.
 */
export class OrganizationLimitExceededError extends ConflictError {}
/** 409 `tenancy_mode_b2b`: the project is already b2b. A project is upgraded once, and never back. */
export class TenancyModeB2BError extends ConflictError {}
/** 412: an `If-Match` that no longer matches. */
export class PreconditionFailedError extends PontiveAPIError {}
/** 422: the request is understood but invalid; `details` says where. */
export class UnprocessableEntityError extends PontiveAPIError {}
/** 429: retried automatically first; this is what is left after the retries. */
export class RateLimitError extends PontiveAPIError {}
/** 5xx */
export class InternalServerError extends PontiveAPIError {}

const STATUS: Record<number, new (status: number, headers: Headers, body: unknown) => PontiveAPIError> = {
  400: BadRequestError,
  401: AuthenticationError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  412: PreconditionFailedError,
  422: UnprocessableEntityError,
  429: RateLimitError,
};

/** A 409's own subclass by its code: the refusals of a project's upgrade to b2b. */
const CONFLICT_CODE: Record<string, new (status: number, headers: Headers, body: unknown) => PontiveAPIError> = {
  preview_stale: PreviewStaleError,
  organization_limit_exceeded: OrganizationLimitExceededError,
  tenancy_mode_b2b: TenancyModeB2BError,
};

/** A call that got no answer: a network failure, a timeout or an abort. */
export class PontiveConnectionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PontiveConnectionError";
  }
}
