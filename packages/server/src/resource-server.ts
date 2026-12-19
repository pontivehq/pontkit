import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

import { approvalDigest, ApprovalError, approvalToolError, ApprovalUnavailableError } from "./approval";
import { AuthorizationError, createAuthorizationClient, type AuthorizationClient, type ResourceRef } from "./authorization";
import { managementBase, managementTokenSource, secretKeyRegion, type ManagementCredential } from "./management-credential";
import { discover } from "./oidc";

/**
 * Resource-server middleware: protect an API or an MCP server with tokens a
 * Pontive instance issued for it (pontive-spec 44 §11).
 *
 * `createResourceServer` verifies bearer tokens locally against each issuer's
 * keys, answers a missing or failing token with the `WWW-Authenticate`
 * challenge an MCP client follows, and serves the API's protected resource
 * metadata (RFC 9728). Per request it calls nothing but the cached JWKS.
 *
 * Approval gates (pontive-spec 51 §10) are the exception: a permission the
 * token lists in `approval_permissions` (`requirePermission`) and a tool whose
 * scope is in `approval_scopes` (`authorizeToolCall`) are checked with Pontive,
 * one call each, with the credential in `approvals`.
 *
 * This entry speaks Web `Request`/`Response` (Next route handlers, Hono,
 * Workers, Bun, Deno). `@pontive/server/resource-server/express` and
 * `@pontive/server/resource-server/mcp` adapt it to Express and to the
 * MCP TypeScript SDK.
 */

/** Who a verified token speaks for, told apart by the subject's id prefix. */
export type PrincipalKind = "user" | "service_account" | "agent";

/** What every verified principal carries. */
interface PrincipalBase {
  /**
   * `user_…`, `sa_…` or `agt_…`: whom the token speaks for.
   *
   * **For a delegated principal (`isDelegated`) this is the delegator, not the
   * caller.** The caller is the agent in `actor`, and its authority is the
   * intersection of the user's and the agent's, never the user's alone. Do not
   * read or write your own data by `principal.sub` alone for a delegated
   * principal: check by token with the authorization client
   * (`@pontive/server/authorization`), which evaluates the pair, or
   * branch on `principal.isDelegated`.
   */
  sub: string;
  /** From the sub's id prefix; no claim needed. A delegated token's subject is a user, so its kind is `"user"`. */
  kind: PrincipalKind;
  /** The client the token was issued to. */
  clientId: string;
  /** The organization the token is scoped to, when it is. */
  orgId?: string;
  /** The token's roles. For a delegated token, already intersected by Pontive (the delegator's roles the agent also holds). */
  roles: string[];
  /**
   * The token's permissions. For a delegated token, already intersected by
   * Pontive. A permission that needs a person's approval for this caller is
   * not here but in `approvalPermissions`.
   */
  permissions: string[];
  /**
   * The permissions the caller holds but may use only with a person's
   * approval (the `approval_permissions` claim, pontive-spec 51 §10.1):
   * `permissionStatus` answers `"approval_required"` for them, and
   * `requirePermission` asks Pontive.
   */
  approvalPermissions: string[];
  /** The token's granted scopes. */
  scopes: string[];
  /**
   * The token's scopes whose tools need a person's approval for this caller
   * (the `approval_scopes` claim, pontive-spec 51 §10.2), read by
   * `authorizeToolCall`.
   */
  approvalScopes: string[];
  /** The agent instance, when the subject itself is an agent. */
  agentInstance?: string;
  /**
   * The third-party app the token was issued to, from its
   * `third_party_client` claim (pontive-spec 44 §8, §11): its `app_` id and
   * how it registered. Absent for a first-party app. A call a service account
   * relayed carries the user's, copied by the exchange. Name the client by
   * this id, never by `clientId`, which for a CIMD client is its metadata
   * document's URL.
   */
  thirdPartyClient?: ThirdPartyClient;
  /** The raw token, e.g. to check permissions by token. */
  token: string;
  /**
   * The API's identifier the token was verified for: the resource server's
   * `resource`, which the token's `aud` holds. A check by token
   * (`@pontive/server/authorization`) and a decision (`pontive.transactions`)
   * send it as `audience`, so Pontive refuses a token minted for another API
   * of the instance too, `invalid_token` (pontive-spec 58 §12 finding 2).
   */
  audience: string;
  /**
   * Every claim of the verified token: the claims template's (say
   * `legacy_user_id`) beside the standard ones the fields above are read
   * from. A claim is whatever the issuer wrote, so check its type before
   * using it.
   */
  claims: Record<string, unknown>;
}

/** A third-party app a token was issued to: the `third_party_client` claim. */
export interface ThirdPartyClient {
  /** The app's `app_` id. */
  id: string;
  /** How it registered: a Client ID Metadata Document, or Dynamic Client Registration. */
  origin: "cimd" | "dcr";
}

/** Who acts for the subject, from the token's `act` claim (RFC 8693 §4.1). */
export interface PrincipalActor {
  /** `agt_…` for an agent acting for its delegator; `sa_…` for an API's backend calling downstream for the user. */
  sub: string;
  kind: "agent" | "service_account";
  /** The agent's running copy, when it named one. */
  agentInstance?: string;
}

/**
 * A token an agent holds for its delegator (profile (b), `act.sub` is
 * `agt_…`). `sub` is the user; `actor` is the agent. Its authority is the
 * intersection of both: answer it with a check by token, never by `sub`.
 */
export interface DelegatedPrincipal extends PrincipalBase {
  isDelegated: true;
  actor: PrincipalActor & { kind: "agent" };
}

/**
 * Any other token: the subject acts for itself. An `actor` here is a
 * registered API's backend service account calling downstream for the user
 * (profile (a)), a conduit: only the subject is evaluated.
 */
export interface UndelegatedPrincipal extends PrincipalBase {
  isDelegated: false;
  actor?: PrincipalActor & { kind: "service_account" };
}

/**
 * The verified caller, as the handler sees it. Narrow on `isDelegated`: a
 * delegated principal's `sub` is the user an agent acts for, and its authority
 * is narrower than that user's.
 */
export type Principal = DelegatedPrincipal | UndelegatedPrincipal;

/**
 * How the token holds a permission (pontive-spec 51 §10.1): `"granted"` in
 * its `permissions`; `"approval_required"` in its `approval_permissions`, so
 * the action needs a person's approval first (make the action check, or use
 * `requirePermission`); `"missing"` in neither.
 */
export type PermissionStatus = "granted" | "approval_required" | "missing";

/** How `principal`'s token holds `permission`. Only `"granted"` lets the action go ahead without asking Pontive. */
export function permissionStatus(
  principal: Pick<Principal, "permissions" | "approvalPermissions">,
  permission: string,
): PermissionStatus {
  if (principal.permissions.includes(permission)) return "granted";
  if (principal.approvalPermissions.includes(permission)) return "approval_required";
  return "missing";
}

/** Whether the token was granted every one of `permissions`. A permission that needs approval is not granted. */
export function hasPermissions(principal: Pick<Principal, "permissions">, ...permissions: string[]): boolean {
  return permissions.every((p) => principal.permissions.includes(p));
}

/** The protected resource metadata document (RFC 9728; pontive-spec 44 §9). */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
  bearer_methods_supported: string[];
  resource_name?: string;
  resource_documentation?: string;
  logo_uri?: string;
}

/**
 * How the resource server gets a management API token to read its own
 * metadata: a token, a function returning one, or the client credentials of
 * the API's backend service account (exchanged at the first issuer for a
 * management-audience token, and reused until it is about to expire).
 */
export type MetadataCredential = ManagementCredential;
export type { ManagementCredential, ResourceRef };
export {
  approvalDigest,
  ApprovalDeniedError,
  ApprovalError,
  ApprovalRequiredError,
  ApprovalUnavailableError,
  approvalToolError,
  canonicalJson,
  type ApprovalContext,
  type ApprovalErrorCode,
  type ApprovalRequest,
  type ApprovalToolResult,
} from "./approval";

/** An MCP tool a scope covers (pontive-spec 44 §5, §12). Only `name` and `title` are read here. */
export interface ApiScopeTool {
  /** The MCP tool name, as `tools/call` sends it. */
  name: string;
  /** Names the tool in an approval's default summary, "Call {title}". */
  title?: string;
  read_only?: boolean;
  destructive?: boolean;
}

/**
 * An API scope as the management API returns it (`GET /v1/apis/{api_id}`,
 * pontive-spec 44 §5), so the dashboard's scopes can be pasted as they are.
 * Only `key` and `tools` are read here.
 */
export interface ApiScope {
  key: string;
  description?: string;
  display_name?: string;
  origin?: "manual" | "tool_import";
  /** The MCP tools the scope covers; a token holding the scope may call each of them (`requireTool`). */
  tools?: ApiScopeTool[];
}

export interface ResourceServerConfig {
  /**
   * The instance's issuer: its auth domain, e.g.
   * `https://acme.auth.us.pontive.app`. A list when the instance has more than
   * one auth domain (a custom domain beside the default): a token from any of
   * them is accepted, and each is listed in `authorization_servers`.
   */
  issuer: string | string[];
  /**
   * The API's identifier, exactly as registered. Tokens must carry it in
   * `aud`, and it is the metadata's `resource`. When it is an http(s) URL the
   * metadata is served under its origin (RFC 9728 §3.1).
   */
  resource: string;
  /**
   * The API's scopes, for `scopes_supported`: keys, or the scopes as the
   * management API returns them (`ApiScope`). A scope's `tools` are the MCP
   * tools a token holding it may call (`requireTool`, pontive-spec 44 §12).
   */
  scopes?: (string | ApiScope)[];
  /**
   * What `requireTool` does with a tool no scope lists. `"deny"` (the
   * default) refuses it with a `403` that names no scope, since no scope
   * could allow it: a tool added to the server after the last tool import is
   * refused, and logged once, until the import lists it. `"allow"` lets any
   * valid token call it.
   */
  unlistedTools?: "deny" | "allow";
  /** The metadata's `resource_name`. */
  resourceName?: string;
  /** The metadata's `resource_documentation`. */
  resourceDocumentation?: string;
  /** The metadata's `logo_uri`. */
  logoUri?: string;
  /**
   * Read the metadata from Pontive instead of building it from this
   * configuration, for an API whose scopes and display fields are kept in the
   * dashboard. It is fetched on first use and cached for five minutes.
   *
   * When no configured scope lists tools, `requireTool` reads the scopes and
   * their tools from the same API (`GET /v1/apis/{api_id}`, with the
   * same credential and `sys:api:read`), cached the same way.
   */
  metadata?: {
    fetch: {
      /** The API's id (`api_…`). */
      apiId: string;
      /** A credential the management API accepts for `GET /v1/apis/{api_id}/resource-metadata`. */
      credential: MetadataCredential;
      /**
       * The management API's origin in the instance's region, e.g. `https://api.us.pontive.com`.
       * A `/v1`, `/mgmt` or `/mgmt/v1` suffix is dropped (`managementBase`).
       */
      managementUrl: string;
    };
  };
  /**
   * Also serve `/.well-known/oauth-authorization-server`, proxying the
   * issuer's own document, for older MCP clients that ask the resource server
   * for it. Default false.
   */
  authorizationServerMetadataProxy?: boolean;
  /**
   * How approval gates ask Pontive (pontive-spec 51 §10). Without it, a
   * gated tool call or permission route is refused with
   * `approval_unavailable`: failing open would make the rule optional.
   */
  approvals?: ApprovalsConfig;
  /** Clock skew allowed on `exp` and `nbf`. Default 60. */
  leewaySeconds?: number;
  /** Defaults to the global `fetch`. Used for discovery, JWKS and metadata. */
  fetch?: typeof fetch;
  /** Where configuration drift is reported. Defaults to `console`. */
  logger?: Pick<Console, "warn">;
}

/** What a tool's approval summary is written from. */
export interface ToolCallInfo {
  /** The tool's name. */
  name: string;
  /** Its arguments, as the client sent them. */
  arguments: Record<string, unknown>;
  principal: Principal;
}

/** Configures approval gates (pontive-spec 51 §10). */
export interface ApprovalsConfig {
  /**
   * A credential holding `sys:authz:check` in the instance: its secret key
   * (`pontive_sk_…`), a token or a function returning one, or a service
   * account's client credentials (exchanged at the first issuer).
   */
  credential: ManagementCredential;
  /**
   * The management API's origin in the instance's region, e.g.
   * `https://api.us.pontive.com`; the authz host is derived from it. Default:
   * the region a secret key names.
   */
  managementUrl?: string;
  /** The authz host, when it is not beside `managementUrl`. */
  authzUrl?: string;
  /**
   * The API's id (`api_…`): a tool gate is checked on the resource
   * `{ type: "sys_api", id }`. Default: `metadata.fetch.apiId`.
   */
  apiId?: string;
  /**
   * Per tool, the summary the approver reads (1 to 200 characters, plain
   * text): "Write src/app.ts (2.1 KB)". Default: "Call {tool title}".
   */
  summary?: Record<string, (call: ToolCallInfo) => string | undefined | Promise<string | undefined>>;
}

/** What a route needs of the token beyond its being valid. */
export interface BearerOptions {
  /** Every one of these must be granted. */
  scopes?: string[];
}

/** What `authorizePermission` asks Pontive with, for a permission that needs approval. */
export interface PermissionApproval {
  /**
   * The resource the action is on. Default: the token's organization,
   * `{ type: "org", id: orgId }`, else the root, `{ type: "root", id }` with
   * the token's `instance` claim; with neither the call is refused as
   * `approval_unavailable`.
   */
  resource?: ResourceRef;
  /** What the approver reads, 1 to 200 characters: "Pay invoice INV-0042, $2,500.00 to Globex". */
  summary?: string;
  /** The call's details, digested to bind a one-call approval to this exact call ({@link approvalDigest}). */
  details?: unknown;
  /** Pins the request a retry is for. */
  requestId?: string;
}

/** A permission route's options: the bearer options, and how its approval is asked for. */
export interface PermissionRouteOptions<R = Request> extends BearerOptions {
  /** The resource the action is on; default the token's organization. */
  resource?: (request: R, principal: Principal) => ResourceRef | Promise<ResourceRef>;
  /** What the approver reads. */
  summary?: (request: R, principal: Principal) => string | undefined | Promise<string | undefined>;
  /** The call's details, digested to bind a one-call approval (read a Web request's body from `request.clone()`). */
  details?: (request: R, principal: Principal) => unknown;
}

/** What `authorizeToolCall` knows of the call beyond its name. */
export interface ToolCallOptions {
  /** The tool's title, for the default summary; default the title its scope lists, then its name. */
  title?: string;
  /** Pins the approval request a retry is for. */
  requestId?: string;
  /**
   * The call's JSON-RPC id. A call `authorizeToolCalls` already let through
   * at the HTTP layer, approval and all, is not asked about again for the
   * same principal, so a one-call approval is never spent twice.
   */
  callId?: string | number;
}

/**
 * Where the approval gate of a tool call runs (pontive-spec 51 §10.2).
 * `"http"` (the default): `authorizeToolCalls` and `requireToolScopes` gate it
 * before the transport, answering a refused single call with a JSON-RPC tool
 * error naming the approval URL. `"handler"`: they test scopes only and leave
 * the gate to `withToolScopes`, which can send the client the approval page
 * by URL-mode elicitation; the server must then use `withToolScopes`.
 */
export type ToolApprovalLayer = "http" | "handler";

/** Options of the HTTP-layer tool check. */
export interface ToolCallsOptions {
  /** Default `"http"`. */
  approvals?: ToolApprovalLayer;
}

/** Anything with request headers: a Web `Request`, `Headers`, or a Node/Express request. */
export type RequestLike =
  | Request
  | { headers: Headers | Record<string, string | string[] | undefined> };

/** A route handler pair, e.g. to export from a Next `route.ts`. */
export interface RouteHandlers {
  GET(request: Request): Promise<Response>;
  OPTIONS(request: Request): Promise<Response>;
}

/**
 * Why a request was refused: a `401` (no token, or one that failed) or a
 * `403` (a valid token without a scope the route needs). `toResponse()` is the
 * answer to send.
 */
export class BearerError extends Error {
  constructor(
    readonly status: 401 | 403,
    /** Absent when no token was sent (RFC 6750 §3.1). */
    readonly code: "invalid_token" | "insufficient_scope" | "insufficient_permission" | undefined,
    /** The `WWW-Authenticate` header value. */
    readonly wwwAuthenticate: string,
    /**
     * What was wrong, in the stable words `error_description` carries: never
     * an underlying error's text, which `cause` keeps for the log.
     */
    description: string,
    options?: { cause?: unknown },
  ) {
    super(description, options);
    this.name = "BearerError";
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code ?? "unauthorized", error_description: this.message },
      { status: this.status, headers: { "www-authenticate": this.wwwAuthenticate, "cache-control": "no-store" } },
    );
  }
}

export interface ResourceServer {
  /** The API identifier tokens must carry in `aud`. */
  readonly resource: string;
  /** The accepted issuers. */
  readonly issuers: readonly string[];
  /** The clock skew allowed on `exp` and `nbf`. */
  readonly leewaySeconds: number;
  /** The metadata's URL, named in every challenge; absent for an identifier that is not an http(s) URL. */
  readonly metadataUrl: string | undefined;
  /**
   * The configured `logger`, or `console`: where the adapters log an error
   * they answer without its text, such as a paid call that could not be
   * decided.
   */
  readonly logger: Pick<Console, "warn">;
  /** The paths the metadata is served at: the RFC 9728 §3.1 path-suffixed one first. */
  readonly metadataPaths: readonly string[];

  /** Verifies the request's bearer token. Throws a `BearerError` when it is missing, fails, or lacks a scope. */
  verify(request: RequestLike, options?: BearerOptions): Promise<Principal>;
  /** Verifies a raw token, as `verify` does. */
  verifyToken(token: string, options?: BearerOptions): Promise<Principal>;
  /** The protected resource metadata document. */
  metadata(): Promise<ProtectedResourceMetadata>;
  /**
   * A guard for Web-standard handlers: the principal, or the `401`/`403`
   * response to return as it is.
   */
  requireBearer(options?: BearerOptions): (request: Request) => Promise<Principal | Response>;

  /**
   * The scopes that list an MCP tool (pontive-spec 44 §12), from the
   * configured scopes, else from the API in Pontive when `metadata.fetch` is
   * set. Empty for a tool no scope lists.
   */
  scopesForTool(name: string): Promise<string[]>;
  /**
   * Refuses a principal that holds none of the scopes listing the tool: a
   * `BearerError` `403` with `error="insufficient_scope"` and
   * `scope="<every scope listing the tool>"`, any one of which would do. A
   * tool no scope lists follows `unlistedTools`.
   */
  authorizeTool(principal: Principal, name: string): Promise<void>;
  /**
   * `authorizeToolCall` for every `tools/call` in a JSON-RPC message or batch,
   * as an MCP client posts it; any other message passes. Throws the first
   * refusal: a scope refusal as the `403` `BearerError` the client can step
   * up from, an approval refusal as an `ApprovalError` (answer it with
   * {@link approvalResponse}). Run it on the parsed body before the MCP
   * transport sees it. With `approvals: "handler"` it tests scopes only and
   * leaves approval to `withToolScopes`.
   */
  authorizeToolCalls(principal: Principal, message: unknown, options?: ToolCallsOptions): Promise<void>;
  /**
   * The approval gate of one tool call (pontive-spec 51 §10.2), after
   * `authorizeTool`'s scope test: when a scope the token holds that lists the
   * tool is in its `approval_scopes`, Pontive is asked, by token, on
   * `{ type: "sys_api", id: approvals.apiId }` with the scope as the action,
   * the arguments' digest and the tool's summary. Resolves when the call may
   * go ahead; throws an {@link ApprovalRequiredError} (retry with its
   * `requestId` once approved), an `ApprovalDeniedError`, or an
   * {@link ApprovalUnavailableError} when no credential is configured. A tool
   * not gated makes no network call.
   */
  authorizeToolCall(principal: Principal, name: string, args: unknown, options?: ToolCallOptions): Promise<void>;
  /**
   * A guard for a Web-standard handler that serves one tool: the principal,
   * or the response to return as it is. A gated tool asks for approval
   * (`authorizeToolCall`) with the arguments of the body's `tools/call`, or
   * the JSON body itself when it is not JSON-RPC; a refused `tools/call` is
   * answered with a JSON-RPC tool error naming the approval URL, any other
   * request with the `403` approval answer ({@link approvalResponse}).
   */
  requireTool(
    name: string,
    options?: BearerOptions & { arguments?: (request: Request) => unknown },
  ): (request: Request) => Promise<Principal | Response>;

  /**
   * Holds the principal to `permission`: granted by the token, it resolves
   * with no network call; listed in its `approval_permissions`, it makes the
   * action check (pontive-spec 51 §7.1) and resolves when Pontive allows it.
   * Throws a `403` {@link BearerError} `insufficient_permission` when the
   * token holds neither or Pontive denies it, an {@link ApprovalRequiredError}
   * while a person must approve, an `ApprovalDeniedError`, or an
   * {@link ApprovalUnavailableError} without `approvals`.
   */
  authorizePermission(principal: Principal, permission: string, approval?: PermissionApproval): Promise<void>;
  /**
   * A guard for a Web-standard handler that needs `permission`: the
   * principal, or the response to return as it is (`401`, `403`
   * `insufficient_scope` or `insufficient_permission`, or the `403`
   * `approval_required` answer with the approval URL).
   */
  requirePermission(permission: string, options?: PermissionRouteOptions): (request: Request) => Promise<Principal | Response>;

  /** `GET` and `OPTIONS` for the protected resource metadata route. */
  readonly metadataRoute: RouteHandlers;
  /** `GET` and `OPTIONS` for the authorization server metadata proxy (404 unless the proxy is on). */
  readonly authorizationServerMetadataRoute: RouteHandlers;
  /**
   * Answers any of the well-known routes this server serves (both metadata
   * paths, and the AS-metadata proxy when on), or null for any other path. For
   * a catch-all: `return (await rs.handleWellKnown(req)) ?? next()`.
   */
  handleWellKnown(request: Request): Promise<Response | null>;
}

const PRM_PATH = "/.well-known/oauth-protected-resource";
const AS_PATH = "/.well-known/oauth-authorization-server";
const METADATA_TTL_MS = 5 * 60 * 1000;
const AS_METADATA_TTL_MS = 10 * 60 * 1000;

/** OIDC's own scopes, which a token may carry beside the API's. */
const OIDC_SCOPES = new Set(["openid", "profile", "email", "address", "phone", "offline_access"]);

const KINDS: Record<string, PrincipalKind> = { user: "user", sa: "service_account", agt: "agent" };

/** jose errors that mean the token is bad, rather than that the keys could not be fetched. */
const INVALID_TOKEN_CODES = new Set([
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JWT_INVALID",
  "ERR_JWS_INVALID",
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JOSE_NOT_SUPPORTED",
]);

/**
 * What an invalid token's `error_description` says for an error jose threw:
 * the words of the cause it matches, as every Pontive SDK words it, never
 * jose's own text, which the error keeps for the log.
 */
function invalidTokenDescription(err: unknown): string {
  const { code, claim, reason } = (err ?? {}) as { code?: string; claim?: string; reason?: string };
  switch (code) {
    case "ERR_JWT_EXPIRED":
      return "the token has expired";
    case "ERR_JWT_INVALID":
    case "ERR_JWS_INVALID":
      return "the token is not a JWT";
    case "ERR_JWS_SIGNATURE_VERIFICATION_FAILED":
      return "the token's signature does not verify";
    case "ERR_JWKS_NO_MATCHING_KEY":
    case "ERR_JWKS_MULTIPLE_MATCHING_KEYS":
      return "no key of the issuer matches the token";
    case "ERR_JOSE_ALG_NOT_ALLOWED":
    case "ERR_JOSE_NOT_SUPPORTED":
      return "the token's signing algorithm is not accepted";
    case "ERR_JWT_CLAIM_VALIDATION_FAILED":
      if (reason === "missing") return "the token lacks a required claim";
      if (reason !== "check_failed") break;
      switch (claim) {
        case "iss":
          return "the token's issuer is not accepted";
        case "aud":
          return "the token is not for this audience";
        case "typ":
          return "the token's type is not accepted";
        case "nbf":
        case "iat":
          return "the token is not valid yet";
        case "exp":
          return "the token has expired";
      }
  }
  return "the token is not valid";
}

/** The `error_description` of a token this server verified and Pontive refused, when asked about a call made with it. */
const PONTIVE_REFUSED_DESCRIPTION = "Pontive did not accept the token";

const trimSlash = (value: string) => value.replace(/\/+$/, "");

/** Where the metadata lives for an http(s) identifier (RFC 9728 §3.1); undefined for any other. */
function metadataLocation(resource: string): { url: string; paths: string[] } | undefined {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;

  const suffix = url.pathname === "/" ? "" : trimSlash(url.pathname);
  return {
    url: `${url.origin}${PRM_PATH}${suffix}`,
    paths: suffix ? [`${PRM_PATH}${suffix}`, PRM_PATH] : [PRM_PATH],
  };
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The `third_party_client` claim, `{ id, origin }`, as the principal's field; nothing when the token has none. */
function thirdPartyClientOf(claim: unknown): { thirdPartyClient?: ThirdPartyClient } {
  const c = claim as { id?: unknown; origin?: unknown } | null | undefined;
  if (!c || typeof c !== "object" || typeof c.id !== "string" || !c.id || typeof c.origin !== "string") return {};
  return { thirdPartyClient: { id: c.id, origin: c.origin as ThirdPartyClient["origin"] } };
}

function headerOf(request: RequestLike, name: string): string | undefined {
  const headers = request.headers;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;

  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** The token from `Authorization: Bearer …`, the only bearer method this server supports. */
function bearerToken(request: RequestLike): string | undefined {
  const match = /^Bearer[ ]+([^ ]+)[ ]*$/i.exec(headerOf(request, "authorization") ?? "");
  return match?.[1];
}

const corsHeaders = (request: Request): Record<string, string> => ({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": request.headers.get("access-control-request-headers") ?? "*",
  "access-control-max-age": "86400",
});

/**
 * A value fetched on first use and kept for five minutes. A failed refresh
 * keeps the last good value, logged; with none, the failure is thrown. One
 * fetch at a time.
 */
function cachedLoader<T>(load: () => Promise<T>, what: string, logger: Pick<Console, "warn">) {
  let fetched: { at: number; value: T } | undefined;
  let fetching: Promise<T> | undefined;
  return {
    get last(): T | undefined {
      return fetched?.value;
    },
    get(): Promise<T> {
      if (fetched && Date.now() - fetched.at < METADATA_TTL_MS) return Promise.resolve(fetched.value);
      fetching ??= load()
        .then((value) => {
          fetched = { at: Date.now(), value };
          return value;
        })
        .catch((err: unknown) => {
          if (fetched) {
            logger.warn(`[pontive] ${what} refresh failed; serving the cached copy: ${String(err)}`);
            return fetched.value;
          }
          throw err;
        })
        .finally(() => {
          fetching = undefined;
        });
      return fetching;
    },
  };
}

/**
 * The answer to a JSON-RPC message whose tool call an approval refused
 * (pontive-spec 51 §7.2): for a single `tools/call`, the call's own result, a
 * tool error naming the approval URL (HTTP `200`, `isError: true`), which a
 * model reads and shows its user; for anything else (a batch, or no JSON-RPC
 * id), the `403` approval answer.
 */
export function approvalResponse(message: unknown, err: ApprovalError): Response {
  if (message && typeof message === "object" && !Array.isArray(message)) {
    const { method, id, params } = message as { method?: unknown; id?: unknown; params?: { name?: unknown } };
    if (method === "tools/call" && (typeof id === "string" || typeof id === "number")) {
      const tool = typeof params?.name === "string" ? params.name : "the tool";
      return Response.json(
        { jsonrpc: "2.0", id, result: approvalToolError(tool, err) },
        { headers: { "cache-control": "no-store" } },
      );
    }
  }
  return err.toResponse();
}

/**
 * What a permission route asks approval with, from its options; only computed
 * when the token lists the permission in `approval_permissions`.
 */
export async function permissionApproval<R>(
  request: R,
  principal: Principal,
  permission: string,
  options: PermissionRouteOptions<R> | undefined,
): Promise<PermissionApproval | undefined> {
  if (permissionStatus(principal, permission) !== "approval_required" || !options) return undefined;
  const resource = options.resource ? await options.resource(request, principal) : undefined;
  const summary = options.summary ? await options.summary(request, principal) : undefined;
  const details = options.details ? await options.details(request, principal) : undefined;
  return {
    ...(resource ? { resource } : {}),
    ...(summary ? { summary } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

export function createResourceServer(config: ResourceServerConfig): ResourceServer {
  const issuers = (Array.isArray(config.issuer) ? config.issuer : [config.issuer]).map(trimSlash);
  if (issuers.length === 0 || issuers.some((i) => !i)) throw new Error("resource server: issuer is required");
  if (!config.resource) throw new Error("resource server: resource is required");

  const resource = config.resource;
  const fetchImpl = config.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const logger = config.logger ?? console;
  const leeway = config.leewaySeconds ?? 60;
  const location = metadataLocation(resource);
  const configuredScopes = (config.scopes ?? []).map((s) => (typeof s === "string" ? s : s.key));
  const unlistedTools = config.unlistedTools ?? "deny";

  if (config.metadata?.fetch && !location) {
    throw new Error("resource server: metadata is only served for an http(s) resource identifier");
  }

  // One remote key set per issuer: jose caches the keys for ten minutes and
  // refetches on an unknown kid (at most every 30 s), which is how a key
  // rotation is picked up. A failed discovery is not cached.
  const keySets = new Map<string, Promise<JWTVerifyGetKey>>();
  const keySet = (issuer: string): Promise<JWTVerifyGetKey> => {
    let pending = keySets.get(issuer);
    if (!pending) {
      pending = discover(issuer, fetchImpl)
        .then((disc) => createRemoteJWKSet(new URL(disc.jwks_uri), { [customFetch]: fetchImpl }))
        .catch((err: unknown) => {
          keySets.delete(issuer);
          throw err;
        });
      keySets.set(issuer, pending);
    }
    return pending;
  };

  const challenge = (scopes: string[], error?: "invalid_token"): string => {
    const params: string[] = [];
    if (location) params.push(`resource_metadata=${quote(location.url)}`);
    if (scopes.length) params.push(`scope=${quote(scopes.join(" "))}`);
    if (error) params.push(`error=${quote(error)}`);
    return params.length ? `Bearer ${params.join(", ")}` : "Bearer";
  };

  const unauthorized = (scopes: string[], description: string, tokenSent: boolean, cause?: unknown) =>
    new BearerError(
      401,
      tokenSent ? "invalid_token" : undefined,
      challenge(scopes, tokenSent ? "invalid_token" : undefined),
      description,
      cause === undefined ? undefined : { cause },
    );

  const insufficientScope = (scopes: string[], description = "the token lacks a scope this route needs") => {
    const params = [`error="insufficient_scope"`, `scope=${quote(scopes.join(" "))}`];
    if (location) params.push(`resource_metadata=${quote(location.url)}`);
    return new BearerError(403, "insufficient_scope", `Bearer ${params.join(", ")}`, description);
  };

  // --- metadata -------------------------------------------------------------

  const localMetadata = (): ProtectedResourceMetadata => ({
    resource,
    authorization_servers: [...issuers],
    ...(configuredScopes.length ? { scopes_supported: [...configuredScopes] } : {}),
    bearer_methods_supported: ["header"],
    ...(config.resourceName ? { resource_name: config.resourceName } : {}),
    ...(config.resourceDocumentation ? { resource_documentation: config.resourceDocumentation } : {}),
    ...(config.logoUri ? { logo_uri: config.logoUri } : {}),
  });

  const credentialToken = config.metadata?.fetch
    ? managementTokenSource({ ...config.metadata.fetch, issuer: issuers[0]!, fetch: fetchImpl })
    : () => Promise.reject(new Error("resource server: no metadata credential"));

  const fetchMetadata = async (): Promise<ProtectedResourceMetadata> => {
    const { apiId, managementUrl } = config.metadata!.fetch;
    const url = `${managementBase(managementUrl)}/v1/apis/${encodeURIComponent(apiId)}/resource-metadata`;
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${await credentialToken()}` } });
    if (!res.ok) throw new Error(`resource metadata fetch failed: ${res.status}`);

    const doc = (await res.json()) as ProtectedResourceMetadata;
    // The metadata must describe the resource whose tokens this server accepts.
    if (doc.resource !== resource) {
      throw new Error(`resource metadata names ${doc.resource}, but this server accepts tokens for ${resource}`);
    }
    // Every issuer this server accepts is an authorization server for it.
    doc.authorization_servers = [...new Set([...(doc.authorization_servers ?? []), ...issuers])];
    doc.bearer_methods_supported = ["header"];
    return doc;
  };

  const fetchedMetadata = cachedLoader(fetchMetadata, "resource metadata", logger);

  const metadata = async (): Promise<ProtectedResourceMetadata> => {
    if (!location) throw new Error(`resource server: no metadata for ${resource}, which is not an http(s) URL`);
    if (!config.metadata?.fetch) return localMetadata();
    return fetchedMetadata.get();
  };

  // --- tool scopes (44 §12) -----------------------------------------------------

  // A tool's scopes, every scope whose `tools` lists it, and the first title one gives it.
  type ToolEntry = { scopes: string[]; title?: string };
  const toolMapOf = (scopes: readonly (string | ApiScope)[]): Map<string, ToolEntry> => {
    const map = new Map<string, ToolEntry>();
    for (const scope of scopes) {
      if (typeof scope === "string" || !Array.isArray(scope.tools)) continue;
      for (const tool of scope.tools) {
        if (typeof tool?.name !== "string") continue;
        const entry = map.get(tool.name) ?? { scopes: [] };
        if (!entry.scopes.includes(scope.key)) entry.scopes.push(scope.key);
        if (!entry.title && typeof tool.title === "string" && tool.title) entry.title = tool.title;
        map.set(tool.name, entry);
      }
    }
    return map;
  };

  const configuredToolMap = toolMapOf(config.scopes ?? []);

  const fetchToolMap = async (): Promise<Map<string, ToolEntry>> => {
    const { apiId, managementUrl } = config.metadata!.fetch;
    const url = `${managementBase(managementUrl)}/v1/apis/${encodeURIComponent(apiId)}`;
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${await credentialToken()}` } });
    if (!res.ok) throw new Error(`api fetch failed: ${res.status}`);

    const api = (await res.json()) as { identifier?: string; scopes?: ApiScope[] };
    if (api.identifier !== resource) {
      throw new Error(`api ${apiId} is ${String(api.identifier)}, but this server accepts tokens for ${resource}`);
    }
    return toolMapOf(Array.isArray(api.scopes) ? api.scopes : []);
  };

  // Configured tools win; the API in Pontive is read only when none are configured.
  const fetchedToolMap =
    configuredToolMap.size === 0 && config.metadata?.fetch ? cachedLoader(fetchToolMap, "api scopes", logger) : undefined;

  const toolEntry = async (name: string): Promise<ToolEntry | undefined> =>
    (fetchedToolMap ? await fetchedToolMap.get() : configuredToolMap).get(name);

  const scopesForTool = async (name: string): Promise<string[]> => [...((await toolEntry(name))?.scopes ?? [])];

  const warnedTools = new Set<string>();
  const authorizeTool = async (principal: Principal, name: string): Promise<void> => {
    const scopes = await scopesForTool(name);
    if (scopes.length === 0) {
      if (!warnedTools.has(name)) {
        warnedTools.add(name);
        logger.warn(
          `[pontive] the tool "${name}" is listed by no scope of ${resource}` +
            (unlistedTools === "deny" ? "; calls to it are refused until a tool import lists it" : ""),
        );
      }
      if (unlistedTools === "allow") return;
      // No scope could allow it, so the challenge names none and asks for no step-up.
      const params = location ? ` resource_metadata=${quote(location.url)}` : "";
      throw new BearerError(403, "insufficient_scope", `Bearer${params}`, `no scope of this API lists the tool "${name}"`);
    }
    if (scopes.some((scope) => principal.scopes.includes(scope))) return;
    throw insufficientScope(scopes, `the token holds none of the scopes that list the tool "${name}": ${scopes.join(", ")}`);
  };


  // --- approval gates (51 §10) ------------------------------------------------

  const approvals = config.approvals;
  const approvalsManagementUrl = (() => {
    if (!approvals) return undefined;
    if (approvals.managementUrl) return approvals.managementUrl;
    const region = typeof approvals.credential === "string" ? secretKeyRegion(approvals.credential) : undefined;
    if (region) return `https://api.${region}.pontive.com`;
    return config.metadata?.fetch.managementUrl;
  })();
  if (approvals && !approvalsManagementUrl && !approvals.authzUrl) {
    throw new Error("resource server: approvals needs managementUrl (or a secret key, which names its region)");
  }
  const authz: AuthorizationClient | undefined = approvals
    ? createAuthorizationClient({
        // Without a management URL the authz host was given; the client derives nothing from this one then.
        managementUrl: approvalsManagementUrl ?? approvals.authzUrl!,
        ...(approvals.authzUrl ? { authzUrl: approvals.authzUrl } : {}),
        credential: approvals.credential,
        issuer: issuers[0]!,
        fetch: fetchImpl,
      })
    : undefined;
  const approvalApiId = approvals?.apiId ?? config.metadata?.fetch.apiId;

  const unavailable = (what: string) =>
    new ApprovalUnavailableError(`${what} needs a person's approval, and this server has no credential to ask Pontive with (approvals.credential)`);

  // Asks Pontive for a gated call. Anything but an answer (the credential
  // refused, the authz host down or failing) fails closed as
  // approval_unavailable, as a missing credential does, logged once per kind:
  // a gate that errors must neither let the call through nor crash the route.
  const warnedAsk = new Set<string>();
  const askPontive = async <T>(what: string, ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask();
    } catch (err) {
      if (err instanceof ApprovalError) throw err;
      // The caller's token, not this server's credential: the client must obtain a new one.
      if (err instanceof AuthorizationError && err.code === "invalid_token") throw unauthorized([], PONTIVE_REFUSED_DESCRIPTION, true, err);
      const kind =
        err instanceof AuthorizationError
          ? `${err.status}${err.code ? ` ${err.code}` : ""}`
          : `${(err as Error)?.name ?? "error"}`;
      if (!warnedAsk.has(kind)) {
        warnedAsk.add(kind);
        logger.warn(
          `[pontive] approvals: the authz host could not answer (${kind}: ${(err as Error)?.message ?? String(err)}); ` +
            "gated calls are refused as approval_unavailable until it does. Check approvals.credential: it needs sys:authz:check",
        );
      }
      throw new ApprovalUnavailableError(`${what} needs a person's approval, and Pontive could not be asked (${kind})`);
    }
  };

  // The token's scope that gates the tool: one listing it, held, and in
  // approval_scopes. A tool reached through a sibling scope is still gated.
  const gatingScope = (principal: Principal, scopes: string[]): string | undefined =>
    scopes.find((scope) => principal.scopes.includes(scope) && principal.approvalScopes.includes(scope));

  const toolArguments = (args: unknown): Record<string, unknown> =>
    args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};

  // Calls let through at the HTTP layer after an approval check, per principal
  // object (the one the transport hands the handler): the handler's gate does
  // not check them again, which would ask for a second approval.
  const passed = new WeakMap<Principal, Set<string>>();
  const callKey = (id: string | number, name: string) => `${typeof id}:${String(id)}\u0000${name}`;

  // The gate; true when it asked Pontive and was allowed.
  const gateToolCall = async (principal: Principal, name: string, args: unknown, options?: ToolCallOptions): Promise<boolean> => {
    await authorizeTool(principal, name);
    const entry = await toolEntry(name);
    // The first gated scope in the API's scope order: Pontive evaluates the rules of the scope the check names.
    const scope = gatingScope(principal, entry?.scopes ?? []);
    if (!scope) return false;
    if (options?.callId !== undefined && passed.get(principal)?.delete(callKey(options.callId, name))) return false;
    if (!authz) throw unavailable(`the tool "${name}"`);
    if (!approvalApiId) {
      throw new ApprovalUnavailableError(`the tool "${name}" needs a person's approval, and approvals.apiId is not configured`);
    }

    const argumentsObject = toolArguments(args);
    const write = approvals?.summary?.[name];
    const summary =
      (write ? await write({ name, arguments: argumentsObject, principal }) : undefined) ||
      `Call ${options?.title || entry?.title || name}`;
    let detailsDigest: string;
    try {
      detailsDigest = await approvalDigest(argumentsObject);
    } catch (err) {
      // A number outside an IEEE 754 double, say: arguments that cannot be digested bind no approval.
      throw insufficientPermission(`the arguments of the call to the tool "${name}" cannot be digested`, err);
    }
    const allowed = await askPontive(`the tool "${name}"`, () =>
      authz.check(principal, scope, { type: "sys_api", id: approvalApiId }, {
        approval: {
          summary,
          detailsDigest,
          tool: name,
          ...(options?.requestId ? { requestId: options.requestId } : {}),
        },
      }),
    );
    // sys_api evaluates only the approval rules: a deny with no approval reason is still a refusal.
    if (!allowed) throw insufficientScope([scope], `Pontive refused the tool "${name}"`);
    return true;
  };

  const authorizeToolCall = async (principal: Principal, name: string, args: unknown, options?: ToolCallOptions) => {
    await gateToolCall(principal, name, args, options);
  };

  const authorizeToolCalls = async (principal: Principal, message: unknown, options?: ToolCallsOptions): Promise<void> => {
    const layer = options?.approvals ?? "http";
    for (const m of Array.isArray(message) ? message : [message]) {
      if (!m || typeof m !== "object") continue;
      const { method, params, id } = m as { method?: unknown; params?: { name?: unknown; arguments?: unknown }; id?: unknown };
      // A call without a name is the SDK's to refuse, as invalid params.
      if (method !== "tools/call" || typeof params?.name !== "string") continue;
      if (layer === "handler") {
        await authorizeTool(principal, params.name);
        continue;
      }
      const callId = typeof id === "string" || typeof id === "number" ? id : undefined;
      if ((await gateToolCall(principal, params.name, params.arguments ?? {})) && callId !== undefined) {
        let set = passed.get(principal);
        if (!set) passed.set(principal, (set = new Set()));
        set.add(callKey(callId, params.name));
      }
    }
  };

  // A one-tool route's arguments: the body's tools/call arguments, or the JSON body when it is not JSON-RPC.
  const bodyArguments = async (request: Request): Promise<{ gated: boolean; args: unknown; body?: unknown }> => {
    let body: unknown;
    try {
      body = await request.clone().json();
    } catch {
      return { gated: true, args: {} };
    }
    if (body && typeof body === "object" && !Array.isArray(body) && "jsonrpc" in body) {
      const { method, params } = body as { method?: unknown; params?: { arguments?: unknown } };
      // Only a call runs the tool; initialize, tools/list and the rest ask nothing.
      return method === "tools/call" ? { gated: true, args: params?.arguments ?? {}, body } : { gated: false, args: {}, body };
    }
    return { gated: true, args: body };
  };

  const requireTool =
    (name: string, options?: BearerOptions & { arguments?: (request: Request) => unknown }) => async (request: Request) => {
      let body: unknown;
      try {
        const principal = await verify(request, options);
        const call = options?.arguments ? { gated: true, args: await options.arguments(request) } : await bodyArguments(request);
        body = "body" in call ? call.body : undefined;
        if (!call.gated) {
          await authorizeTool(principal, name);
          return principal;
        }
        const callId = (body as { id?: unknown } | undefined)?.id;
        const approved = await gateToolCall(principal, name, call.args);
        if (approved && (typeof callId === "string" || typeof callId === "number")) {
          let set = passed.get(principal);
          if (!set) passed.set(principal, (set = new Set()));
          set.add(callKey(callId, name));
        }
        return principal;
      } catch (err) {
        if (err instanceof ApprovalError) return approvalResponse(body, err);
        if (err instanceof BearerError) return err.toResponse();
        throw err;
      }
    };

  const insufficientPermission = (description: string, cause?: unknown) =>
    new BearerError(
      403,
      "insufficient_permission",
      `Bearer error="insufficient_permission"${location ? `, resource_metadata=${quote(location.url)}` : ""}`,
      description,
      cause === undefined ? undefined : { cause },
    );

  const authorizePermission = async (principal: Principal, permission: string, approval?: PermissionApproval) => {
    const status = permissionStatus(principal, permission);
    if (status === "granted") return;
    if (status === "missing") throw insufficientPermission(`the token lacks the permission "${permission}" this route needs`);
    if (!authz) throw unavailable(`the permission "${permission}"`);

    // The token's permissions are its organization's, or the root's without one.
    const instance = typeof principal.claims.instance === "string" && principal.claims.instance ? principal.claims.instance : undefined;
    const resource =
      approval?.resource ??
      (principal.orgId ? { type: "org", id: principal.orgId } : instance ? { type: "root", id: instance } : undefined);
    if (!resource) {
      throw new ApprovalUnavailableError(
        `the permission "${permission}" needs a person's approval, and the token names neither an organization nor an instance to ask on`,
      );
    }
    const detailsDigest = approval?.details !== undefined ? await approvalDigest(approval.details) : undefined;
    const allowed = await askPontive(`the permission "${permission}"`, () =>
      authz.check(principal, permission, resource, {
        approval: {
          ...(approval?.summary ? { summary: approval.summary } : {}),
          ...(detailsDigest ? { detailsDigest } : {}),
          ...(approval?.requestId ? { requestId: approval.requestId } : {}),
        },
      }),
    );
    if (!allowed) throw insufficientPermission(`Pontive refused the permission "${permission}"`);
  };

  const requirePermission = (permission: string, options?: PermissionRouteOptions) => async (request: Request) => {
    try {
      const principal = await verify(request, options);
      await authorizePermission(principal, permission, await permissionApproval(request, principal, permission, options));
      return principal;
    } catch (err) {
      if (err instanceof BearerError || err instanceof ApprovalError) return err.toResponse();
      throw err;
    }
  };

  // --- scope drift ------------------------------------------------------------

  const warned = new Set<string>();
  const warnUnknownScopes = (scopes: string[]) => {
    const known = new Set([...configuredScopes, ...(fetchedMetadata.last?.scopes_supported ?? [])]);
    // Nothing declared, nothing to drift from.
    if (known.size === 0) return;

    for (const scope of scopes) {
      if (known.has(scope) || OIDC_SCOPES.has(scope) || warned.has(scope)) continue;
      warned.add(scope);
      logger.warn(
        `[pontive] a verified token for ${resource} carries the scope "${scope}", which this resource server's configuration does not list`,
      );
    }
  };

  // --- verification -----------------------------------------------------------

  const verifyToken = async (token: string, options?: BearerOptions): Promise<Principal> => {
    const required = options?.scopes ?? [];

    let unverified: JWTPayload;
    try {
      unverified = decodeJwt(token);
    } catch {
      throw unauthorized(required, "the token is not a JWT", true);
    }

    const issuer = typeof unverified.iss === "string" ? trimSlash(unverified.iss) : undefined;
    if (!issuer || !issuers.includes(issuer)) throw unauthorized(required, "the token's issuer is not accepted", true);

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, await keySet(issuer), {
        issuer: unverified.iss as string,
        audience: resource,
        clockTolerance: leeway,
        // An access token (RFC 9068). An ID token is never one, and its
        // audience is the client besides.
        typ: "at+jwt",
        requiredClaims: ["exp", "sub"],
      }));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code && INVALID_TOKEN_CODES.has(code)) throw unauthorized(required, invalidTokenDescription(err), true, err);
      throw err;
    }

    const sub = payload.sub!;
    const kind = KINDS[sub.slice(0, sub.indexOf("_"))];
    if (!kind) throw unauthorized(required, "the token's subject is not a user, service account or agent", true);

    const base = {
      sub,
      kind,
      clientId: typeof payload.client_id === "string" ? payload.client_id : typeof payload.azp === "string" ? payload.azp : "",
      ...(typeof payload.org_id === "string" && payload.org_id ? { orgId: payload.org_id } : {}),
      roles: stringArray(payload.roles),
      permissions: stringArray(payload.permissions),
      approvalPermissions: stringArray(payload.approval_permissions),
      scopes: typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [],
      approvalScopes: stringArray(payload.approval_scopes),
      ...(kind === "agent" && typeof payload.agent_instance === "string"
        ? { agentInstance: payload.agent_instance }
        : {}),
      ...thirdPartyClientOf(payload.third_party_client),
      token,
      audience: resource,
      claims: payload,
    };

    const act = payload.act as { sub?: unknown; agent_instance?: unknown } | undefined;
    const actorSub = act && typeof act.sub === "string" ? act.sub : undefined;
    let principal: Principal;
    if (actorSub?.startsWith("agt_")) {
      principal = {
        ...base,
        isDelegated: true,
        actor: {
          sub: actorSub,
          kind: "agent",
          ...(typeof act!.agent_instance === "string" ? { agentInstance: act!.agent_instance } : {}),
        },
      };
    } else if (actorSub?.startsWith("sa_")) {
      principal = { ...base, isDelegated: false, actor: { sub: actorSub, kind: "service_account" } };
    } else if (actorSub) {
      // An act this server does not know how to evaluate: refuse it rather
      // than let the subject's authority stand for an unknown caller.
      throw unauthorized(required, "the token's actor is not an agent or a service account", true);
    } else {
      principal = { ...base, isDelegated: false };
    }

    warnUnknownScopes(principal.scopes);

    if (required.some((scope) => !principal.scopes.includes(scope))) throw insufficientScope(required);

    return principal;
  };

  const verify = async (request: RequestLike, options?: BearerOptions): Promise<Principal> => {
    const token = bearerToken(request);
    if (!token) throw unauthorized(options?.scopes ?? [], "a bearer token is required", false);
    return verifyToken(token, options);
  };

  const requireBearer = (options?: BearerOptions) => async (request: Request) => {
    try {
      return await verify(request, options);
    } catch (err) {
      if (err instanceof BearerError) return err.toResponse();
      throw err;
    }
  };

  // --- well-known routes ------------------------------------------------------

  const metadataRoute: RouteHandlers = {
    async GET(request) {
      if (!location) return new Response(null, { status: 404 });
      try {
        return Response.json(await metadata(), {
          headers: { "cache-control": "max-age=300", ...corsHeaders(request) },
        });
      } catch (err) {
        logger.warn(`[pontive] resource metadata unavailable: ${String(err)}`);
        return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: corsHeaders(request) });
      }
    },
    async OPTIONS(request) {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    },
  };

  let asMetadata: { at: number; body: string } | undefined;
  const authorizationServerMetadata = async (): Promise<string> => {
    if (asMetadata && Date.now() - asMetadata.at < AS_METADATA_TTL_MS) return asMetadata.body;

    // RFC 8414's document, or the OIDC discovery document, which is a superset.
    for (const path of [AS_PATH, "/.well-known/openid-configuration"]) {
      const res = await fetchImpl(`${issuers[0]}${path}`);
      if (res.ok) {
        asMetadata = { at: Date.now(), body: await res.text() };
        return asMetadata.body;
      }
    }
    throw new Error(`no authorization server metadata at ${issuers[0]}`);
  };

  const authorizationServerMetadataRoute: RouteHandlers = {
    async GET(request) {
      if (!config.authorizationServerMetadataProxy) return new Response(null, { status: 404 });
      try {
        return new Response(await authorizationServerMetadata(), {
          headers: { "content-type": "application/json", "cache-control": "max-age=300", ...corsHeaders(request) },
        });
      } catch (err) {
        logger.warn(`[pontive] authorization server metadata unavailable: ${String(err)}`);
        return Response.json({ error: "temporarily_unavailable" }, { status: 502, headers: corsHeaders(request) });
      }
    },
    async OPTIONS(request) {
      if (!config.authorizationServerMetadataProxy) return new Response(null, { status: 404 });
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    },
  };

  const route = (handlers: RouteHandlers, request: Request): Promise<Response> => {
    if (request.method === "GET" || request.method === "HEAD") return handlers.GET(request);
    if (request.method === "OPTIONS") return handlers.OPTIONS(request);
    return Promise.resolve(new Response(null, { status: 405, headers: { allow: "GET, OPTIONS" } }));
  };

  const handleWellKnown = async (request: Request): Promise<Response | null> => {
    const path = trimSlash(new URL(request.url).pathname);
    if (location?.paths.includes(path)) return route(metadataRoute, request);
    if (config.authorizationServerMetadataProxy && path === AS_PATH) {
      return route(authorizationServerMetadataRoute, request);
    }
    return null;
  };

  return {
    resource,
    issuers,
    leewaySeconds: leeway,
    metadataUrl: location?.url,
    metadataPaths: location?.paths ?? [],
    logger,
    verify,
    verifyToken,
    metadata,
    requireBearer,
    scopesForTool,
    authorizeTool,
    authorizeToolCalls,
    authorizeToolCall,
    requireTool,
    authorizePermission,
    requirePermission,
    metadataRoute,
    authorizationServerMetadataRoute,
    handleWellKnown,
  };
}
