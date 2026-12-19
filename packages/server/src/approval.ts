/**
 * Agent approvals (pontive-spec 51): the "approval required" answer of a
 * check, the errors that carry it, and the digest that binds an approval to
 * the exact call the approver saw.
 *
 * A customer marks some actions as needing a person's approval when an agent
 * or a third-party client does them. Pontive's check then answers neither yes
 * nor no but **approval required**, with a link the approver opens; the
 * caller's retry is allowed once they approve.
 */

import type { Decision } from "./management/generated/types";

/** An approval request as a check's answer names it (pontive-spec 51 §7.1). */
export interface ApprovalRequest {
  /** `apr_…`. */
  id: string;
  /** `pending` while the approvers decide; `approved` once they have and before it is used. */
  status: string;
  /** The hosted page where an approver decides: `https://<auth domain>/approve?approval_request=apr_…`. */
  url?: string;
  /** When a pending request expires, RFC 3339. */
  expiresAt?: string;
  /** Seconds to wait before retrying. */
  retryAfter?: number;
}

/** What an action check tells Pontive about the call (pontive-spec 51 §6.2, §7.1). */
export interface ApprovalContext {
  /** Shown to the approver, 1 to 200 characters of plain text: "Pay invoice INV-0042, $2,500.00 to Globex". Display only. */
  summary?: string;
  /** `sha256:<hex>` over the call's details ({@link approvalDigest}); ties a one-call approval to this exact call. */
  detailsDigest?: string;
  /** Pins the request a retry is for; one that does not match the call's binding is ignored. */
  requestId?: string;
  /** The MCP tool the gate came from, for a tool gate (pontive-spec 51 §10.2). */
  tool?: string;
}

/**
 * The refusal codes an approval answer carries: §7's three, `approval_unavailable`
 * (no credential to ask with, §10.2), and the limits' `approval_queue_full`
 * and `approval_rate_limited` (§13), where no request was made.
 */
export type ApprovalErrorCode =
  | "approval_required"
  | "approval_denied"
  | "approval_expired"
  | "approval_unavailable"
  | "approval_queue_full"
  | "approval_rate_limited"
  | (string & {});

/**
 * A call that did not go ahead because of an approval rule. `toResponse()` is
 * the `403` an HTTP API sends its caller (pontive-spec 51 §7.2):
 * `{ "error": { "code", "message", "approval_request_id", "approval_url", "expires_at", "retry_after" } }`,
 * with a `Retry-After` header when there is a wait.
 */
export class ApprovalError extends Error {
  constructor(
    readonly code: ApprovalErrorCode,
    /** The request, when the answer names one. */
    readonly request: ApprovalRequest | undefined,
    message: string,
    retryAfter?: number,
  ) {
    super(message);
    this.name = "ApprovalError";
    this.#retryAfter = retryAfter;
  }

  readonly #retryAfter: number | undefined;

  /** The decision that refused, when `pontive.transactions` threw it (pontive-spec 56 §6.1). */
  decision?: Decision;

  /** The request's id (`apr_…`), when there is one. */
  get requestId(): string | undefined {
    return this.request?.id;
  }

  /** The page an approver opens, when there is a request. */
  get approvalUrl(): string | undefined {
    return this.request?.url;
  }

  /** When a pending request expires, RFC 3339. */
  get expiresAt(): string | undefined {
    return this.request?.expiresAt;
  }

  /** Seconds to wait before retrying. */
  get retryAfter(): number | undefined {
    return this.request?.retryAfter ?? this.#retryAfter;
  }

  toResponse(): Response {
    const r = this.request;
    const retryAfter = this.retryAfter;
    return Response.json(
      {
        error: {
          code: this.code,
          message: this.message,
          ...(r?.id ? { approval_request_id: r.id } : {}),
          ...(r?.url ? { approval_url: r.url } : {}),
          ...(r?.expiresAt ? { expires_at: r.expiresAt } : {}),
          ...(retryAfter !== undefined ? { retry_after: retryAfter } : {}),
        },
      },
      {
        status: 403,
        headers: { "cache-control": "no-store", ...(retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {}) },
      },
    );
  }
}

/** One item of a batch, or one listed resource, that needs approval. */
export interface ApprovalRequiredItem {
  /** The item's index in the batch, or in the distinct ids `filterAccessible` asked about. */
  index: number;
  permission: string;
  resource: { type: string; id: string };
  /** The binding's pending or approved request, when one exists; a batch or a listing never creates one. */
  request?: ApprovalRequest;
}

/**
 * The action is allowed, but a person must approve it first (pontive-spec 51
 * §7). Show the caller `approvalUrl` (or let an MCP client open it) and retry
 * once approved; the retry finds the approval by its binding.
 *
 * Only an action check (a `check` with `approval` set) creates a request. A
 * plain check, a batch and a listing answer with the binding's existing
 * request when there is one, else with none: make the action check to ask.
 */
export class ApprovalRequiredError extends ApprovalError {
  constructor(
    request: ApprovalRequest | undefined,
    extra?: {
      /** A batch's or listing's items that need approval, each with its request when one exists. */
      items?: ApprovalRequiredItem[];
      /** Every item's answer, for a batch: `false` for an item that needs approval. */
      answers?: boolean[];
      message?: string;
    },
  ) {
    super(
      "approval_required",
      request,
      extra?.message ??
        (request?.url ? `approval required: an approver decides at ${request.url}` : "approval required"),
    );
    this.name = "ApprovalRequiredError";
    this.items = extra?.items;
    this.answers = extra?.answers;
  }

  /** For a batch or a listing: the items that need approval. */
  readonly items: ApprovalRequiredItem[] | undefined;
  /** For a batch: every item's answer, `false` for an item that needs approval. */
  readonly answers: boolean[] | undefined;
}

/**
 * The approver denied the request (`approval_denied`), or it expired
 * undecided or unused (`approval_expired`). Both are final: a retry makes a
 * new request.
 */
export class ApprovalDeniedError extends ApprovalError {
  constructor(code: "approval_denied" | "approval_expired", request: ApprovalRequest | undefined, message?: string) {
    super(code, request, message ?? (code === "approval_denied" ? "the approver denied the request" : "the approval request expired"));
    this.name = "ApprovalDeniedError";
  }
}

/**
 * A gated call that cannot ask Pontive: no credential holding
 * `sys:authz:check` is configured (pontive-spec 51 §10.2). Refused rather
 * than let through, which would make the rule optional.
 */
export class ApprovalUnavailableError extends ApprovalError {
  constructor(message: string) {
    super("approval_unavailable", undefined, message);
    this.name = "ApprovalUnavailableError";
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** A decision context's `approval_request`, read leniently; undefined without an id. */
export function approvalRequestOf(context: unknown): ApprovalRequest | undefined {
  const raw = context && typeof context === "object" ? (context as { approval_request?: unknown }).approval_request : undefined;
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  if (!id) return undefined;
  const url = str(r.url);
  const expiresAt = str(r.expires_at);
  const retryAfter = num(r.retry_after);
  return {
    id,
    status: str(r.status) ?? "pending",
    ...(url ? { url } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

/** A decision context's `reason`. */
export function reasonOf(context: unknown): string | undefined {
  return context && typeof context === "object" ? str((context as { reason?: unknown }).reason) : undefined;
}

/**
 * The error a refused decision's context stands for, or undefined when it is
 * not about an approval (an ordinary deny). `approval_required` is an
 * {@link ApprovalRequiredError}; `approval_denied` and `approval_expired` an
 * {@link ApprovalDeniedError}; any other `approval_` reason (a limit, §13) an
 * {@link ApprovalError} with that code.
 */
export function approvalErrorOf(context: unknown): ApprovalError | undefined {
  const reason = reasonOf(context);
  if (!reason?.startsWith("approval_")) return undefined;
  const request = approvalRequestOf(context);
  if (reason === "approval_required") return new ApprovalRequiredError(request);
  if (reason === "approval_denied" || reason === "approval_expired") return new ApprovalDeniedError(reason, request);
  const retryAfter = num((context as { retry_after?: unknown }).retry_after);
  return new ApprovalError(reason, request, `no approval request could be made: ${reason}`, retryAfter);
}

/** An MCP tool result, structurally: what a refused tool call is answered with. */
export interface ApprovalToolResult {
  content: { type: "text"; text: string }[];
  isError: true;
}

/**
 * The tool error an approval refusal is answered with (pontive-spec 51 §7.2):
 * text naming the approval URL, for the model to show its user.
 */
export function approvalToolError(tool: string, err: ApprovalError): ApprovalToolResult {
  const url = err.approvalUrl;
  let text: string;
  switch (err.code) {
    case "approval_required":
      text = url
        ? `Approval required: calling "${tool}" needs a person's approval. Open ${url} to review it, then call the tool again.`
        : `Approval required: calling "${tool}" needs a person's approval.`;
      break;
    case "approval_denied":
      text = `Approval denied: the approver denied calling "${tool}". Do not retry it unless the user asks.`;
      break;
    case "approval_expired":
      text = `Approval expired: the request to call "${tool}" was not decided or used in time. Calling it again asks again.`;
      break;
    case "approval_unavailable":
      text = `Approval unavailable for "${tool}": ${err.message}`;
      break;
    default:
      // A limit (pontive-spec 51 §13): no request was made.
      text =
        `No approval could be requested for "${tool}" now (${err.code}).` +
        (err.retryAfter !== undefined ? ` Try again in ${err.retryAfter} seconds.` : "");
  }
  return { content: [{ type: "text", text }], isError: true };
}

/** The longest summary Pontive accepts. */
export const MAX_SUMMARY_LENGTH = 200;

/** A summary cut to {@link MAX_SUMMARY_LENGTH} characters (code points), or undefined when blank. */
export function clampSummary(summary: string | undefined): string | undefined {
  const s = summary?.trim();
  if (!s) return undefined;
  const chars = [...s];
  return chars.length <= MAX_SUMMARY_LENGTH ? s : `${chars.slice(0, MAX_SUMMARY_LENGTH - 1).join("")}…`;
}

/** The wire shape of an {@link ApprovalContext}: `context.approval`, and the context's own `tool` and `approval_request_id`. */
export function approvalWireContext(approval: ApprovalContext): Record<string, unknown> {
  const summary = clampSummary(approval.summary);
  return {
    approval: {
      ...(summary ? { summary } : {}),
      ...(approval.detailsDigest ? { details_digest: approval.detailsDigest } : {}),
    },
    ...(approval.tool ? { tool: approval.tool } : {}),
    ...(approval.requestId ? { approval_request_id: approval.requestId } : {}),
  };
}

/**
 * What {@link canonicalJson} throws for a number RFC 8785 cannot write, one
 * outside an IEEE 754 double: JSON holds `1e400`, which parses to Infinity,
 * so a caller's arguments as sent may carry one. @internal
 */
export class NumberOutOfRangeError extends TypeError {
  constructor(value: number) {
    super(`canonicalJson: ${value} has no JSON form`);
    this.name = "NumberOutOfRangeError";
  }
}

/**
 * The canonical JSON of a value, per RFC 8785 (JCS): object keys sorted by
 * UTF-16 code units, no whitespace, numbers in ECMAScript form (`2500.0` is
 * `2500`, `1e21` is `1e+21`). As `JSON.stringify` does, `toJSON` is honoured
 * and a property whose value is `undefined`, a function or a symbol is left
 * out (`null` in an array). Throws a `TypeError` on a non-finite number or a
 * bigint.
 */
export function canonicalJson(value: unknown): string {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return canonicalJson((value as { toJSON(): unknown }).toJSON());
  }
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new NumberOutOfRangeError(value);
      // ECMAScript's Number-to-String is JCS's number form; -0 is "0".
      return JSON.stringify(value);
    case "string":
      // JSON.stringify's escaping is JCS's: the short escapes, \u00xx for other controls.
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (skipped(v) ? "null" : canonicalJson(v))).join(",")}]`;
      const obj = value as Record<string, unknown>;
      // The default sort compares UTF-16 code units, as JCS orders keys.
      const keys = Object.keys(obj)
        .filter((k) => !skipped(obj[k]))
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: a ${typeof value} has no JSON form`);
  }
}

const skipped = (v: unknown) => v === undefined || typeof v === "function" || typeof v === "symbol";

/**
 * The `details_digest` of a call's details (pontive-spec 51 §6.2): `sha256:`
 * and the lowercase hex SHA-256 of their canonical JSON ({@link canonicalJson}).
 * For a tool, the details are its arguments. Every Pontive SDK digests the
 * same details to the same value.
 */
export async function approvalDigest(details: unknown): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(details))));
  return `sha256:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
