import { ApprovalError, approvalToolError } from "../approval";
import {
  AuthorizationUnavailableError,
  ConsumeBusyError,
  EntitlementUnavailableError,
  IdempotencyKeyExhaustedError,
  IdempotencyKeyReusedError,
  PontiveAPIError,
} from "../management/errors";
import { CustomerUnresolvedError } from "../management/usage";
import { IDEMPOTENCY_KEY_ARGUMENT } from "./call";
import {
  AuthorizationRefusedError,
  authorizationRefusalText,
  CallerError,
  EntitlementRefusedError,
  entitlementRefusalText,
  INVALID_REQUEST_MESSAGE,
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
 * The `400` of a call that cannot be decided as sent: a {@link CallerError}'s
 * `message`, or for anything else, or none, the same words whatever made it
 * so. No error's own text is ever the caller's: it is for the server's log.
 * @internal
 */
export function invalidRequestResponse(err?: unknown): Response {
  const message = err instanceof CallerError && err.message ? err.message : INVALID_REQUEST_MESSAGE;
  return apiError(400, "invalid_request", message);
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
 * | {@link CallerError} | `400` `invalid_request`, its `message` saying what to change |
 * | `IdempotencyKeyReusedError`, `IdempotencyKeyExhaustedError` | `422` with the code: the call was not run and needs a new key |
 *
 * No answer carries an error's own text, which may quote what the caller
 * sent, name the server's code or repeat Pontive's words: each says the SDK's
 * own. `metadataUrl` is the resource server's, named in a `WWW-Authenticate`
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
  if (err instanceof TransactionIdRequiredError) {
    return apiError(400, "transaction_id_required", "The call needs a transaction id, the same on every retry of it.");
  }
  if (err instanceof CallerError) return invalidRequestResponse(err);
  if (err instanceof IdempotencyKeyReusedError) {
    return apiError(422, "idempotency_key_reused", "This idempotency key was already used for a different call. Send the call again with a new key.");
  }
  if (err instanceof IdempotencyKeyExhaustedError) {
    return apiError(422, "idempotency_key_exhausted", "This idempotency key can no longer be replayed. Send the call again with a new key.");
  }
  if (err instanceof PontiveAPIError && err.code === "invalid_token") {
    return bearer(401, "invalid_token", "Pontive did not accept the token", metadataUrl);
  }
  return undefined;
}

/** An MCP tool result, structurally: a refused call's answer. */
export interface DecisionToolResult {
  content: { type: "text"; text: string }[];
  isError: true;
}

/** A tool error's words for a call that cannot be decided as sent, whatever made it so. @internal */
export const INVALID_REQUEST_GENERIC = "it could not be decided as sent";

/**
 * The tool error an MCP server answers for a decision's error that stopped
 * a call to `tool` (pontive-spec 56 §6.2), the same words in every Pontive
 * server SDK: text naming the reason, and for an entitlement the limit, never
 * the explanation. An approval error is `approvalToolError`'s, naming the
 * approval page. A transaction id billing will not replay says the call was
 * not run and needs a new key; a call with no transaction id asks for an
 * `idempotency_key` argument; a {@link CallerError} is `The tool
 * "pay_invoice" was not run: it could not be decided: {message}.`. Anything
 * else is `… it could not be decided.`, with no error's text: log it.
 */
export function decisionToolError(tool: string, err: unknown): DecisionToolResult {
  if (err instanceof ApprovalError) return approvalToolError(tool, err);
  return { content: [{ type: "text", text: refusalToolText(tool, decisionToolWhy(err) ?? "it could not be decided") }], isError: true };
}

/**
 * Why a decision's error stopped the call, in a tool error's words: each
 * refusal's, and a {@link CallerError}'s message; undefined for anything
 * else, which is answered in the generic words and logged. @internal
 */
export function decisionToolWhy(err: unknown): string | undefined {
  if (err instanceof AuthorizationRefusedError) return authorizationRefusalText(err.reason, err.refusedSide);
  if (err instanceof EntitlementRefusedError) return entitlementRefusalText(err.reason, err.limit, err.feature);
  if (err instanceof InsufficientScopeError) return `the token lacks the scope ${err.scopes.join(", ")}`;
  if (err instanceof ConsumeBusyError) {
    return `the Customer's usage is busy${err.retryAfter !== undefined ? `; try again in ${err.retryAfter} seconds` : "; try again"}`;
  }
  if (err instanceof AuthorizationUnavailableError) return "authorization is unavailable; try again later";
  if (err instanceof EntitlementUnavailableError) return "billing is unavailable; try again later";
  if (err instanceof TransactionIdRequiredError) {
    return `it has no transaction id (transaction_id_required); call again with an ${IDEMPOTENCY_KEY_ARGUMENT} argument`;
  }
  if (err instanceof IdempotencyKeyReusedError) {
    return "its idempotency key was already used for a different call (idempotency_key_reused); call again with a new key";
  }
  if (err instanceof IdempotencyKeyExhaustedError) {
    return "its idempotency key can no longer be replayed (idempotency_key_exhausted); call again with a new key";
  }
  if (err instanceof CallerError) return err.message ? `it could not be decided: ${err.message}` : INVALID_REQUEST_GENERIC;
  if (err instanceof CustomerUnresolvedError || (err instanceof PontiveAPIError && err.code === "customer_unresolved")) {
    return "no billing account pays for this caller (customer_unresolved)";
  }
  if (err instanceof PontiveAPIError && err.code === "invalid_token") return "Pontive did not accept the token (invalid_token)";
  return undefined;
}

