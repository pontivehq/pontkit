/**
 * Server-side sessions for Pontive apps, on Web `Request`/`Response`.
 *
 * `createServerAuth` gives a server three things: routes for signing in and
 * out, a read-only `getSession`, and a `refresh` for middleware that keeps the
 * session's access token current without ever spending a refresh token twice.
 * Framework packages (such as `@pontive/nextjs/server`) wrap it; use it
 * directly in anything else that speaks Request and Response.
 *
 * `Pontive` is the management API client (all of it is in
 * `@pontive/server/management`). `requestApproval` is CIBA for agents: a
 * person's approval asked for before acting (pontive-spec 51 §9).
 * `providerTokens` releases a user's provider token (their Google or Slack
 * token) to an agent acting for them or an API's backend (pontive-spec 62).
 *
 * Config falls back to the `PONTIVE_*` environment variables, and development
 * with no issuer runs in keyless mode (see `./keyless`, exported as
 * `@pontive/server/keyless` for the `pontive` CLI).
 */
export { CLAIM_ROUTE, createServerAuth, PONTIVE_SERVER_VERSION } from "./auth";
export type { ServerAuthOptions } from "./auth";
export { PONTIVE_ENV, type TenancyMode } from "./env";
export { ACCESS_COOKIE, SESSION_HINT_COOKIE } from "./browser-mode";
export { FRONTEND_API_PREFIX } from "./frontend-api";
export type { PageRuntimeConfig } from "./runtime-config";
/** The auth proxy's header rules, which `@pontive/nextjs`'s `createAuthProxy` shares. */
export { downstreamHeaders, upstreamHeaders } from "./proxy-headers";
export type {
  ProviderProps,
  ProviderSession,
  ProviderSessionUser,
  RefreshOutcome,
  ServerAuth,
  Session,
  SessionUser,
  WidgetAudience,
} from "./server-auth";
/** The signed-in widgets' token route in server mode (pontive-spec 52 §15.3). */
export { WIDGET_TOKEN_HEADER, WIDGET_TOKEN_ROUTE } from "./server-auth";
export {
  ORGANIZATION_ERROR_PARAM,
  SWITCH_ORGANIZATION_ROUTE,
  switchOrganizationPath,
  type Organization,
} from "./organization";
export { DEFAULT_SCOPES, type ApiConfig, type ServerAuthConfig } from "./config";
export {
  actorLimitReached,
  AuthorizationRefusedError,
  callDigest,
  CallerError,
  AuthorizationUnavailableError,
  ConsumeBusyError,
  CustomerUnresolvedError,
  decisionErrorResponse,
  EntitlementRefusedError,
  EntitlementUnavailableError,
  HeldCall,
  IDEMPOTENCY_KEY_ARGUMENT,
  IdempotencyKeyExhaustedError,
  IdempotencyKeyReusedError,
  InsufficientScopeError,
  meteredLimit,
  NoRouteTemplateError,
  Pontive,
  PontiveAPIError,
  PontiveConnectionError,
  TransactionIdRequiredError,
  routeCall,
  UsageEventRejectedError,
  type AllowedDecision,
  type DecisionCall,
  type DecisionHoldLine,
  type DecisionPrincipal,
  type RequireAndConsumeOptions,
  type RequireAndHoldOptions,
  type SettleLine,
  type EntitlementCheck,
  type EntitlementConsumption,
  type EntitlementDenialReason,
  type FromTokenOptions,
  type PontiveOptions,
  type TokenPrincipal,
  type UsageAttribution,
  type UsageTrackResult,
  ResourceFilter,
  ResourceFilterError,
  type Explanation,
  type ExplainRow,
  type FilterRequest,
  type ResourceFilterEntry,
  type SqlFragments,
  type ToSqlOptions,
} from "./management";
export {
  OrganizationLimitExceededError,
  PLATFORM_URL,
  PontivePlatform,
  PreviewStaleError,
  TenancyModeB2BError,
  type PontivePlatformOptions,
  type PlatformTypes,
} from "./platform";
export {
  CibaError,
  requestApproval,
  type ApprovalAction,
  type ApprovedToken,
  type RequestApprovalOptions,
} from "./ciba";
export {
  interactionToolError,
  InteractionRequiredError,
  PROVIDER_ACCESS_TOKEN_TYPE,
  ProviderTokenError,
  providerTokens,
  type InteractionReason,
  type ProviderToken,
  type ProviderTokenRequest,
  type ProviderTokens,
  type ProviderTokensOptions,
} from "./provider-tokens";
export {
  approvalDigest,
  ApprovalDeniedError,
  ApprovalError,
  ApprovalRequiredError,
  ApprovalUnavailableError,
  canonicalJson,
  type ApprovalContext,
  type ApprovalErrorCode,
  type ApprovalRequest,
  type ApprovalRequiredItem,
} from "./approval";
