import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { ApprovalError, ApprovalRequiredError } from "./approval";
import { PRINCIPAL_KEY, toMcpAuthInfo } from "./mcp-auth-info";
import { BearerError, type BearerOptions, type Principal, type ResourceServer } from "./resource-server";

/**
 * The MCP TypeScript SDK's bearer-auth verifier, over a resource server from
 * `@pontive/server/resource-server`. The only entry that imports
 * `@modelcontextprotocol/sdk`, an optional peer dependency.
 *
 * ```ts
 * import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
 *
 * app.use(wellKnown(rs)); // from @pontive/server/resource-server/express
 * app.post("/mcp", requireBearerAuth(bearerAuthOptions(rs, { scopes: ["files:read"] })), handler);
 * // in a tool: principalOf(extra.authInfo)
 * ```
 *
 * Per tool (pontive-spec 44 §12): `requireToolScopes(rs)` (Express entry)
 * refuses a `tools/call` at the HTTP layer with a `403` the client steps up
 * from, and `withToolScopes(server, rs)` holds every tool handler to the same
 * rule inside the server, and to its approval gate (pontive-spec 51 §10.2).
 */

export { PRINCIPAL_KEY };

/**
 * The SDK's `AuthInfo` for a verified principal, with the principal in
 * `extra.principal`. For a Web-standard transport:
 * `transport.handleRequest(request, { authInfo: authInfo(rs, principal) })`.
 */
export function authInfo(rs: ResourceServer, principal: Principal): AuthInfo {
  return toMcpAuthInfo(rs, principal);
}

/**
 * A verifier for the SDK's `requireBearerAuth`: it returns `AuthInfo` with the
 * principal in `extra.principal`, and throws the SDK's `InvalidTokenError` (a
 * `401`) or `InsufficientScopeError` (a `403`) when the token fails or lacks
 * one of `options.scopes`.
 */
export function tokenVerifier(rs: ResourceServer, options?: BearerOptions): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      try {
        return authInfo(rs, await rs.verifyToken(token, options));
      } catch (err) {
        if (err instanceof BearerError) {
          if (err.status === 403) throw new InsufficientScopeError(err.message);
          throw new InvalidTokenError(err.message);
        }
        throw err;
      }
    },
  };
}

/**
 * Options for the SDK's `requireBearerAuth`: the verifier, the route's scopes
 * (which the SDK checks, naming them in its challenge) and the metadata URL
 * its challenges name.
 */
export function bearerAuthOptions(
  rs: ResourceServer,
  options?: BearerOptions,
): { verifier: OAuthTokenVerifier; requiredScopes: string[]; resourceMetadataUrl?: string } {
  return {
    verifier: tokenVerifier(rs),
    requiredScopes: options?.scopes ?? [],
    ...(rs.metadataUrl ? { resourceMetadataUrl: rs.metadataUrl } : {}),
  };
}

/** The principal the verifier attached, from a tool handler's `extra.authInfo` (or Express's `req.auth`). */
export function principalOf(info: AuthInfo | undefined): Principal | undefined {
  return info?.extra?.[PRINCIPAL_KEY] as Principal | undefined;
}

/**
 * Holds every tool registered on `server` from now on to the scopes that list
 * it (pontive-spec 44 §12; `rs.authorizeTool`): `registerTool` and `tool`
 * wrap the handler, and so does a later `update({ callback })`, under the
 * tool's current name. A call without a verified principal
 * (`extra.authInfo` from `authInfo`, `requireBearer` or the SDK's
 * `requireBearerAuth`), or whose token holds none of the tool's scopes, never
 * reaches the handler: the SDK answers it as a tool error naming the scopes.
 *
 * **Approval gates** (pontive-spec 51 §7.2, §10.2) run here too, where the
 * call's arguments and the client are: a tool whose scope the token lists in
 * `approval_scopes` is checked with Pontive (`rs.authorizeToolCall`, which
 * needs `approvals` in the resource server's configuration). While a person
 * must approve, a client that declared URL-mode elicitation is sent
 * `elicitation/create` with the approval URL, and once it answers the check
 * is retried once with the request's id; otherwise, or when the retry still
 * waits, the call is answered with a tool error naming the URL, and the
 * client's next call goes ahead once approved. A denial, an expiry and a
 * missing credential are tool errors too.
 *
 * A tool error is all a handler can answer, inside a `200`. For the `403`
 * an MCP client steps up from, also refuse the call before the transport with
 * `requireToolScopes(rs)` (Express) or `rs.authorizeToolCalls(principal, body)`;
 * this wrapper is what holds when that is missed. Register tools after
 * wrapping; tools registered before are left as they are.
 *
 * ```ts
 * const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs);
 * server.registerTool("read_file", { description: "Read a file" }, handler); // needs a scope listing read_file
 * ```
 */
export function withToolScopes<S extends McpServer>(server: S, rs: ResourceServer): S {
  type Callback = (...args: unknown[]) => unknown;
  type Extra = { authInfo?: AuthInfo; requestId?: string | number };

  // While a person must approve: URL-mode elicitation when the client
  // declared it, then one retry; the error that stands, or none once allowed.
  const askApproval = async (
    err: ApprovalRequiredError,
    retry: (requestId: string) => Promise<void>,
    extra: Extra | undefined,
  ): Promise<ApprovalError | undefined> => {
    const url = err.approvalUrl;
    const requestId = err.requestId;
    if (!url || !requestId || !server.server.getClientCapabilities()?.elicitation?.url) return err;
    try {
      const answer = await server.server.elicitInput(
        {
          mode: "url",
          message: "This call needs a person's approval. Open the link to review it.",
          url,
          elicitationId: crypto.randomUUID(),
        },
        extra?.requestId !== undefined ? { relatedRequestId: extra.requestId } : undefined,
      );
      if (answer.action !== "accept") return err;
    } catch {
      return err; // No answer from the client: the tool error still names the URL.
    }
    try {
      await retry(requestId);
      return undefined;
    } catch (again) {
      if (again instanceof ApprovalError) return again;
      throw again;
    }
  };

  const gate =
    (ref: Ref, callback: Callback): Callback =>
    async (...args: unknown[]) => {
      // The handler's last argument is the request's extra; the first, with an input schema, the arguments.
      const extra = args[args.length - 1] as Extra | undefined;
      const toolArgs = args.length > 1 ? args[0] : {};
      const principal = principalOf(extra?.authInfo);
      if (!principal) throw new Error(`the tool "${ref.name}" needs a verified Pontive access token`);
      const name = ref.name;
      const authorize = (requestId?: string) =>
        rs.authorizeToolCall(principal, name, toolArgs, {
          ...(ref.title ? { title: ref.title } : {}),
          ...(requestId ? { requestId } : {}),
        });
      try {
        await authorize();
      } catch (err) {
        if (!(err instanceof ApprovalError)) throw err;
        const refused = err instanceof ApprovalRequiredError ? await askApproval(err, authorize, extra) : err;
        if (refused) return approvalToolError(name, refused);
      }
      return callback(...args);
    };

  // The tool's current name and title, which a later update changes, so the
  // handler is held to the scopes of the name it is called by.
  type Ref = { name: string; title?: string };
  const titleOf = (config: unknown): string | undefined => {
    const title = config && typeof config === "object" ? (config as { title?: unknown }).title : undefined;
    return typeof title === "string" && title ? title : undefined;
  };
  const gated = (registered: RegisteredTool, ref: Ref): RegisteredTool => {
    const update = registered.update.bind(registered);
    registered.update = (updates) => {
      if (typeof updates.name === "string") ref.name = updates.name;
      if ("title" in updates) ref.title = titleOf(updates);
      const callback = updates.callback as Callback | undefined;
      update(callback ? { ...updates, callback: gate(ref, callback) as never } : updates);
    };
    return registered;
  };

  const registerTool = server.registerTool.bind(server) as (name: string, config: unknown, cb: Callback) => RegisteredTool;
  server.registerTool = ((name: string, config: unknown, cb: Callback) => {
    const ref: Ref = { name, title: titleOf(config) };
    return gated(registerTool(name, config, gate(ref, cb)), ref);
  }) as never;

  const tool = server.tool.bind(server) as (name: string, ...rest: unknown[]) => RegisteredTool;
  server.tool = ((name: string, ...rest: unknown[]) => {
    const ref: Ref = { name };
    const cb = rest.pop() as Callback;
    return gated(tool(name, ...rest, gate(ref, cb)), ref);
  }) as never;

  return server;
}

/**
 * The tool error an approval refusal is answered with (pontive-spec 51 §7.2):
 * text naming the approval URL, for the model to show its user.
 */
export function approvalToolError(tool: string, err: ApprovalError): CallToolResult {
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
