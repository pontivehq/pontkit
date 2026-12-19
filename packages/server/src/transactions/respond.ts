import { ApprovalError } from "../approval";
import {
  AuthorizationUnavailableError,
  ConsumeBusyError,
  EntitlementUnavailableError,
  IdempotencyKeyExhaustedError,
  IdempotencyKeyReusedError,
  PontiveAPIError,
} from "../management/errors";
import { IDEMPOTENCY_KEY_ARGUMENT } from "./call";
import {
  AuthorizationRefusedError,
  authorizationRefusalText,
  EntitlementRefusedError,
  entitlementRefusalText,
  InsufficientScopeError,
  refusalToolText,
  TransactionIdRequiredError,
} from "./errors";

/**
 * What an API or an MCP server answers its caller for a decision's error
 * (pontive-spec 56 §6.1, §6.2), shared by the Express middleware and the MCP
 * adapter.
 */

const quote = (value: string): string => `"${value.replace(/[\\"]/g, "\\$&")}"`;

const noStore = { "cache-control": "no-store" };

function bearer(status: 401 | 403, code: string, description: string, metadataUrl: string | undefined, extra: string[] = []): Response {
  const params = [`error=${quote(code)}`, ...extra, ...(metadataUrl ? [`resource_metadata=${quote(metadataUrl)}`] : [])];
  return Response.json(
    { error: code, error_description: description },
    { status, headers: { "www-authenticate": `Bearer ${params.join(", ")}`, ...noStore } },
  );
}

function apiError(status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code, message, ...extra } }, { status, headers: { ...noStore, ...headers } });
}

/**
 * The answer an HTTP API sends for an error `requireAndConsume` or
 * `requireAndHold` threw, or undefined for one it should pass on (a bug, a
 * misconfiguration, a refusal of the request itself):
 *
 * | Error | Answer |
 * | --- | --- |
 * | {@link InsufficientScopeError} | `403`, `WWW-Authenticate: Bearer error="insufficient_scope"` |
 * | {@link AuthorizationRefusedError} | `403`, `Bearer error="insufficient_permission"` |
 * | an approval error | its own `403` (pontive-spec 51 §7.2), `Retry-After` when there is a wait |
 * | {@link EntitlementRefusedError} | `402` `{ "error": { "code": <reason>, "message", "limit" } }` |
 * | `ConsumeBusyError` | `429` `consume_busy`, with `Retry-After` |
 * | `AuthorizationUnavailableError`, `EntitlementUnavailableError` | `503` |
 * | `invalid_token` from the route | `401`, `Bearer error="invalid_token"` |
 * | {@link TransactionIdRequiredError} | `400` `transaction_id_required` |
 * | `IdempotencyKeyReusedError`, `IdempotencyKeyExhaustedError` | `422` with the code: the call was not run and needs a new key |
 *
 * `metadataUrl` is the resource server's, named in a `WWW-Authenticate`
 * challenge (`rs.metadataUrl`).
 */
export function decisionErrorResponse(err: unknown, metadataUrl?: string): Response | undefined {
  if (err instanceof InsufficientScopeError) {
    return bearer(403, "insufficient_scope", "the token lacks a scope this route needs", metadataUrl, [`scope=${quote(err.scopes.join(" "))}`]);
  }
  if (err instanceof AuthorizationRefusedError) {
    return bearer(403, "insufficient_permission", authorizationRefusalText(err.reason, err.refusedSide), metadataUrl);
  }
  if (err instanceof ApprovalError) return err.toResponse();
  if (err instanceof EntitlementRefusedError) {
    return apiError(402, err.reason, entitlementRefusalText(err.reason, err.limit, err.feature), { limit: err.limit });
  }
  if (err instanceof ConsumeBusyError) {
    const retryAfter = err.retryAfter;
    return apiError(
      429,
      "consume_busy",
      "the Customer's usage is being recorded by another call; retry with the same transaction id",
      retryAfter !== undefined ? { retry_after: retryAfter } : {},
      retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {},
    );
  }
  if (err instanceof AuthorizationUnavailableError) return apiError(503, "authorization_unavailable", "authorization is unavailable; retry later");
  if (err instanceof EntitlementUnavailableError) return apiError(503, "entitlement_unavailable", "billing is unavailable; retry later");
  if (err instanceof TransactionIdRequiredError) return apiError(400, "transaction_id_required", err.message);
  if (err instanceof IdempotencyKeyReusedError) {
    return apiError(422, "idempotency_key_reused", "This idempotency key was already used for a different call. Send the call again with a new key.");
  }
  if (err instanceof IdempotencyKeyExhaustedError) {
    return apiError(422, "idempotency_key_exhausted", "This idempotency key can no longer be replayed. Send the call again with a new key.");
  }
  if (err instanceof PontiveAPIError && err.code === "invalid_token") {
    return bearer(401, "invalid_token", err.message || "the token is not valid", metadataUrl);
  }
  return undefined;
}

/** An MCP tool result, structurally: a refused call's answer. */
export interface DecisionToolResult {
  content: { type: "text"; text: string }[];
  isError: true;
}

/**
 * The tool error an MCP server answers for a refused decision (pontive-spec
 * 56 §6.2): text naming the reason, and for an entitlement the limit, never
 * the explanation. A transaction id billing will not replay says the call
 * was not run and needs a new key; a call with no transaction id asks for an
 * `idempotency_key` argument. Undefined for an approval error, which
 * `approvalToolError` answers, and for an error to pass on.
 */
export function decisionToolError(tool: string, err: unknown): DecisionToolResult | undefined {
  let why: string | undefined;
  if (err instanceof AuthorizationRefusedError) why = authorizationRefusalText(err.reason, err.refusedSide);
  else if (err instanceof EntitlementRefusedError) why = entitlementRefusalText(err.reason, err.limit, err.feature);
  else if (err instanceof InsufficientScopeError) why = `the token lacks the scope ${err.scopes.join(", ")}`;
  else if (err instanceof ConsumeBusyError) {
    why = `the Customer's usage is busy${err.retryAfter !== undefined ? `; try again in ${err.retryAfter} seconds` : "; try again"}`;
  } else if (err instanceof AuthorizationUnavailableError) why = "authorization is unavailable; try again later";
  else if (err instanceof EntitlementUnavailableError) why = "billing is unavailable; try again later";
  else if (err instanceof TransactionIdRequiredError) {
    why = `it has no transaction id (transaction_id_required); call again with an ${IDEMPOTENCY_KEY_ARGUMENT} argument`;
  } else if (err instanceof IdempotencyKeyReusedError) {
    why = "its idempotency key was already used for a different call (idempotency_key_reused); call again with a new key";
  } else if (err instanceof IdempotencyKeyExhaustedError) {
    why = "its idempotency key can no longer be replayed (idempotency_key_exhausted); call again with a new key";
  }
  if (why === undefined) return undefined;
  return { content: [{ type: "text", text: refusalToolText(tool, why) }], isError: true };
}
