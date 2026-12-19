import { InsufficientScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";

import { ApprovalError, ApprovalRequiredError, approvalToolError } from "./approval";
import { InteractionRequiredError, interactionToolError } from "./provider-tokens";
import type {
  BackgroundCall,
  DecisionHoldLine,
  Transactions,
  HeldCall,
  RequireAndConsumeOptions,
  RequireAndHoldOptions,
  SettleLine,
} from "./transactions/transactions";
import { toolTransactionId, type DecisionCall } from "./transactions/call";
import { CallerError, refusalToolText } from "./transactions/errors";
import { decisionToolError, decisionToolWhy, INVALID_REQUEST_GENERIC, type DecisionToolResult } from "./transactions/respond";
import type { UsagePropertyValue } from "./management/usage";
import { PRINCIPAL_KEY, toMcpAuthInfo } from "./mcp-auth-info";
import { BearerError, type BearerOptions, type Principal, type ResourceRef, type ResourceServer } from "./resource-server";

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
 * It also sends the user the link a provider token's
 * `InteractionRequiredError` names (pontive-spec 62 §9).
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

/** A value read from a tool call's arguments and the verified principal. */
export type FromToolCall<T> = (args: Record<string, unknown>, principal: Principal) => T | Promise<T>;

/**
 * One tool's decision (pontive-spec 56 §6.2): the permission it needs on an
 * object, and what it costs. A tool with `quantity`, or neither `quantity`
 * nor `lines`, is consumed before it runs (`requireAndConsume`); a tool
 * with `lines` is priced after it runs (`requireAndHold`): its worst case is
 * held, then settled from `usage` when it returns, or released when it fails.
 *
 * The call it pays for is the tool's name and its arguments as sent, every
 * member kept, whose digest every decision sends as `call_digest`: a replay
 * of the transaction id with other arguments is refused (58 §12 finding 1).
 */
export interface ToolDecision {
  /** The customer's permission key. */
  permission: string;
  /** The object the permission is checked on, from the arguments. */
  resource: ResourceRef | FromToolCall<ResourceRef>;
  /** The feature a consume uses; required unless `lines` is given. */
  feature?: string;
  /** A decimal, or read from the arguments; 1 when unset. */
  quantity?: number | string | FromToolCall<number | string | undefined>;
  eventType?: string;
  properties?: FromToolCall<Record<string, UsagePropertyValue> | undefined>;
  /** Each line's worst case, for a tool priced after it runs. */
  lines?: DecisionHoldLine[] | FromToolCall<DecisionHoldLine[]>;
  /**
   * The actual usage, from the tool's result: what a held tool settles.
   * Default, or when it answers undefined: the held lines as they are.
   */
  usage?: (result: unknown, args: Record<string, unknown>) => SettleLine[] | undefined;
  /** Seconds, 30 to 3600. Default 600. */
  holdTtl?: number;
  estimateMargin?: number | string;
  /** What an approver reads, where an approval rule gates the call. */
  summary?: FromToolCall<string | undefined>;
  /** The call's details, digested to bind a one-call approval. Default: the arguments as sent. */
  details?: FromToolCall<unknown>;
  /** The `cus_` id of the Customer that pays. Default: the token's organization's. */
  customerId?: FromToolCall<string | undefined>;
  /**
   * The call's transaction id. Without one, or when it answers undefined, it
   * is, in this order (56 §6.2, 58 D7): the call's `idempotency_key`
   * argument when it is a string that is not empty
   * (`IDEMPOTENCY_KEY_ARGUMENT`, read from the arguments as sent); then
   * `{h}:{requestId}`, `h` the first 32 lowercase hex characters of the
   * SHA-256 of the MCP session id, which MCP sets no length for, and the
   * JSON-RPC request id (`sessionTransactionId`), stable across the
   * transport's retries of one call. A stateless server, as MCP 2026-07-28
   * is served, has no session id, so there a call with neither is not run:
   * it is answered with a tool error asking for an `idempotency_key`.
   * Declare `idempotency_key`, a string, in a paid tool's input schema, so a
   * client can repeat a call it lost the answer to without paying twice.
   */
  transactionId?: (args: Record<string, unknown>, extra: ToolCallExtra) => string | undefined;
}

/** What the MCP SDK hands a tool besides its arguments, as the decision reads it. */
export interface ToolCallExtra {
  authInfo?: AuthInfo;
  requestId?: string | number;
  sessionId?: string;
}

/** `withToolScopes`' options. */
export interface ToolScopesOptions {
  /** `pontive.transactions`, from a `Pontive` client with a `decision` key; needed for `tools`. */
  transactions?: Pick<Transactions, "requireAndConsume" | "requireAndHold">;
  /** Per tool name, the decision each call is held to. A tool not in the map makes none. */
  tools?: Record<string, ToolDecision>;
  /** Told when a held tool's settle or release is given up. Default: a warning. */
  onBackgroundError?: (err: unknown, call: BackgroundCall) => void;
  /**
   * Where a paid tool call that could not be decided is logged, with the
   * error the client is never sent. Default: the resource server's logger.
   */
  logger?: Pick<Console, "warn">;
}

const valueOf = async <T>(v: T | FromToolCall<T> | undefined, args: Record<string, unknown>, principal: Principal) =>
  typeof v === "function" ? await (v as FromToolCall<T>)(args, principal) : v;

const asArguments = (args: unknown): Record<string, unknown> =>
  args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};

/** Whether a request schema is `tools/call`'s, by its method literal, so two copies of the MCP SDK agree. */
function isToolCallSchema(schema: unknown): boolean {
  try {
    return (schema as { shape?: { method?: { value?: unknown } } } | undefined)?.shape?.method?.value === "tools/call";
  } catch {
    return false;
  }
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
 * **Paid tools** (pontive-spec 56 §6.2): `options.tools` maps a tool to the
 * decision each call is held to, after its scope and approval gates and
 * before it runs: the permission on an object, and its consume or its hold
 * (`pontive.transactions`, always asked, D8). A refusal is a tool error naming
 * the reason, and for an entitlement the limit ("limit reached for this
 * agent (496 of 500 ai_credits)"), never the explanation; an approval the
 * decision needs is asked by URL-mode elicitation, as above. A held tool is
 * settled from the usage its result reports (`usage`), or at its held lines,
 * and released when it fails or answers a tool error.
 *
 * Each decision pays for the tool's name and its arguments as sent, every
 * member kept, sent as `call_digest` (pontive-spec 56 §5.1). Its transaction
 * id is the map's `transactionId`, else the call's `idempotency_key`
 * argument, else the MCP session id's hash and the JSON-RPC request id
 * (`sessionTransactionId`); a call with none of them, on a stateless server,
 * is not run (56 §6.2, 58 §12 finding 3). A transaction id billing will not
 * replay, `idempotency_key_reused` or `idempotency_key_exhausted`, is a tool
 * error saying the call was not run and needs a new key. The arguments as
 * sent are read from the `tools/call` itself, which the tool's input schema
 * may strip, so wrap the server before registering any tool: with `tools`, a
 * server that already has one is refused.
 *
 * **Provider tokens** (pontive-spec 62 §9): a handler that throws an
 * `InteractionRequiredError` from `providerTokens(…).get` (the user must
 * connect an account, connect it again, grant a scope, or a person must
 * approve the release) is answered as an approval is. A client that declared
 * URL-mode elicitation is sent `elicitation/create` with the error's
 * `interactionUri`, and once it accepts, the handler runs again, once.
 * Otherwise, when the error has no link, or when the retry throws one again,
 * the call is answered with `interactionToolError(err)`: a tool error naming
 * the link and what the user does there, never the token endpoint's words.
 * The error is found through `cause` too.
 *
 * **No error's text reaches the client.** A call its caller can fix, a
 * `CallerError`, is the tool error `The tool "pay_invoice" was not run: it
 * could not be decided: {message}.`: an `idempotency_key` argument, or the
 * transaction id made from the session, that is not 1 to 128 printable
 * ASCII characters, or arguments RFC 8785 cannot canonicalize. A function of
 * the tool's map throws one to tell the client what to change; anything
 * else it throws is `… it could not be decided as sent.`, and any other
 * error of the decision, Pontive's refusal of the request itself or the
 * server's own invalid options, `… it could not be decided.`. Each of those
 * is logged to `logger` with the error.
 *
 * ```ts
 * const server = withToolScopes(new McpServer({ name: "acme-files", version: "1.0.0" }), rs);
 * server.registerTool("read_file", { description: "Read a file" }, handler); // needs a scope listing read_file
 *
 * const billed = withToolScopes(new McpServer({ name: "acme-pay", version: "1.0.0" }), rs, {
 *   transactions: pontive.transactions,
 *   tools: {
 *     pay_invoice: { permission: "invoice_pay", resource: (args) => ({ type: "invoice", id: String(args.id) }), feature: "ai_credits", quantity: 12 },
 *     summarize: {
 *       permission: "document_summarize", resource: (args) => ({ type: "document", id: String(args.id) }),
 *       lines: [{ feature: "llm_output_tokens", quantity: 4096 }],
 *       usage: (result) => [{ feature: "llm_output_tokens", quantity: (result as Summary).outputTokens }],
 *     },
 *   },
 * });
 * ```
 */
export function withToolScopes<S extends McpServer>(server: S, rs: ResourceServer, options: ToolScopesOptions = {}): S {
  type Callback = (...args: unknown[]) => unknown;
  type Extra = ToolCallExtra;
  if (options.tools && Object.keys(options.tools).length && !options.transactions) {
    throw new Error("pontive: withToolScopes' tools need transactions: pass pontive.transactions");
  }

  // Each tools/call's arguments as sent, by the request's extra, which the
  // SDK hands the tool's handler: a paid tool's call digests them, every
  // member kept, and reads its idempotency_key there, both of which the
  // tool's input schema may strip (pontive-spec 56 §5.1, §6.2).
  const sent = new WeakMap<object, { arguments: unknown }>();
  let hooked = true;
  try {
    server.server.assertCanSetRequestHandler("tools/call");
  } catch {
    hooked = false; // A tool was registered already, so the SDK's tools/call handler is in place.
  }
  if (hooked) {
    type Handler = (request: unknown, extra: unknown) => unknown;
    const setRequestHandler = server.server.setRequestHandler.bind(server.server) as (schema: unknown, handler: Handler) => void;
    server.server.setRequestHandler = ((schema: unknown, handler: Handler) =>
      setRequestHandler(
        schema,
        isToolCallSchema(schema)
          ? (request, extra) => {
              if (extra && typeof extra === "object") {
                sent.set(extra, { arguments: (request as { params?: { arguments?: unknown } } | undefined)?.params?.arguments });
              }
              return handler(request, extra);
            }
          : handler,
      )) as never;
  } else if (options.tools && Object.keys(options.tools).length) {
    throw new Error(
      "pontive: wrap the server with withToolScopes before registering any tool: a paid tool's call is read from the tools/call as sent",
    );
  }
  // The arguments as sent, or the handler's when the call was not seen.
  const sentArguments = (extra: Extra | undefined, parsed: unknown): unknown =>
    extra && typeof extra === "object" && sent.has(extra) ? sent.get(extra)!.arguments : parsed;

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
      // The approval binding digests the arguments as sent, as the HTTP layer's gate does.
      const asSent = sentArguments(extra, toolArgs);
      const principal = principalOf(extra?.authInfo);
      if (!principal) throw new Error(`the tool "${ref.name}" needs a verified Pontive access token`);
      const name = ref.name;
      const authorize = (requestId?: string) =>
        rs.authorizeToolCall(principal, name, asArguments(asSent), {
          ...(ref.title ? { title: ref.title } : {}),
          ...(requestId ? { requestId } : {}),
          // A call the HTTP layer already let through is not asked about again.
          ...(extra?.requestId !== undefined && !requestId ? { callId: extra.requestId } : {}),
        });
      try {
        await authorize();
      } catch (err) {
        if (!(err instanceof ApprovalError)) throw err;
        const refused = err instanceof ApprovalRequiredError ? await askApproval(err, authorize, extra) : err;
        if (refused) return approvalToolError(name, refused);
      }
      const run = () => interacting(() => callback(...args), extra);
      const paid = options.tools?.[name];
      if (!paid) return run();
      return decide(name, paid, principal, asArguments(toolArgs), asSent, extra, run);
    };

  // A provider token's InteractionRequiredError from the handler (pontive-spec
  // 62 §9): the link sent by URL-mode elicitation and the handler run once
  // more, or the tool error naming the link.
  const elicitLink = async (err: InteractionRequiredError, extra: Extra | undefined): Promise<boolean> => {
    const url = err.interactionUri;
    if (!url || !server.server.getClientCapabilities()?.elicitation?.url) return false;
    try {
      const answer = await server.server.elicitInput(
        { mode: "url", message: err.elicitationMessage(), url, elicitationId: err.approvalRequestId ?? crypto.randomUUID() },
        extra?.requestId !== undefined ? { relatedRequestId: extra.requestId } : undefined,
      );
      return answer.action === "accept";
    } catch {
      return false; // No answer from the client: the tool error still names the link.
    }
  };
  const interacting = async (handler: () => unknown, extra: Extra | undefined): Promise<unknown> => {
    try {
      return await handler();
    } catch (err) {
      const first = interactionOf(err);
      if (!first) throw err;
      if (!(await elicitLink(first, extra))) return interactionToolError(first);
      try {
        return await handler();
      } catch (again) {
        const still = interactionOf(again);
        if (still) return interactionToolError(still);
        throw again;
      }
    }
  };

  const logger = options.logger ?? rs.logger;

  // A call the map's functions could not make a decision of: a CallerError's
  // message, or the same words whatever else was thrown, which is logged and
  // never sent to the client.
  const undecided = (name: string, err: unknown): DecisionToolResult => {
    logger.warn(`[pontive] the tool "${name}" could not be decided as sent; it was not run:`, err);
    const why = err instanceof CallerError && err.message ? `it could not be decided: ${err.message}` : INVALID_REQUEST_GENERIC;
    return { content: [{ type: "text", text: refusalToolText(name, why) }], isError: true };
  };

  // A decision's error as the tool error: a refusal's words, a CallerError's
  // message, or for anything else the same words, the error logged.
  const refused = (name: string, err: unknown): DecisionToolResult => {
    if (decisionToolWhy(err) === undefined) logger.warn(`[pontive] the tool "${name}" could not be decided; it was not run:`, err);
    return decisionToolError(name, err);
  };

  // The tool's decision, before it runs (pontive-spec 56 §6.2): a consume, or a hold settled or released after.
  const decide = async (
    name: string,
    paid: ToolDecision,
    principal: Principal,
    args: Record<string, unknown>,
    asSent: unknown,
    extra: Extra | undefined,
    run: () => unknown,
  ): Promise<unknown> => {
    const transactions = options.transactions!;
    // The map's, else the idempotency_key argument as sent, else the session id's hash and the request id (56 §6.2).
    let mapped: string | undefined;
    try {
      mapped = paid.transactionId?.(args, extra ?? {});
    } catch (err) {
      return undecided(name, err);
    }
    let transactionId: string;
    try {
      transactionId = await toolTransactionId(mapped, asSent, extra?.sessionId, extra?.requestId);
    } catch (err) {
      return refused(name, err);
    }
    // The tool's name and its arguments as sent, every member kept (56 §5.1).
    const call: DecisionCall = { name, arguments: asSent };
    let resource: ResourceRef | undefined;
    let summary: string | undefined;
    let details: unknown;
    let customerId: string | undefined;
    let quantity: number | string | undefined;
    let properties: Record<string, UsagePropertyValue> | undefined;
    let lines: DecisionHoldLine[] = [];
    try {
      [resource, summary, details, customerId] = await Promise.all([
        valueOf(paid.resource, args, principal),
        paid.summary?.(args, principal),
        paid.details ? paid.details(args, principal) : asArguments(asSent),
        paid.customerId?.(args, principal),
      ]);
      if (paid.lines) lines = (await valueOf(paid.lines, args, principal)) ?? [];
      else [quantity, properties] = await Promise.all([valueOf(paid.quantity, args, principal), paid.properties?.(args, principal)]);
    } catch (err) {
      return undecided(name, err);
    }
    const common = {
      permission: paid.permission,
      resource: resource!,
      transactionId,
      call,
      approval: { ...(summary ? { summary } : {}), ...(details !== undefined ? { details } : {}) },
      ...(customerId ? { customerId } : {}),
      ...(options.onBackgroundError ? { onBackgroundError: options.onBackgroundError } : {}),
    };

    // An approval the decision needs is asked as the tool gate's is: elicitation, then one retry.
    const withApproval = async <T>(ask: () => Promise<T>): Promise<{ value: T } | { result: unknown }> => {
      let value: T | undefined;
      const once = async () => {
        value = await ask();
      };
      try {
        await once();
      } catch (err) {
        if (!(err instanceof ApprovalError)) return { result: refused(name, err) };
        let stands: ApprovalError | undefined;
        try {
          stands = err instanceof ApprovalRequiredError ? await askApproval(err, () => once(), extra) : err;
        } catch (again) {
          // Decided again once approved, and refused otherwise.
          return { result: refused(name, again) };
        }
        if (stands) return { result: approvalToolError(name, stands) };
      }
      return { value: value as T };
    };

    if (!paid.lines) {
      if (!paid.feature) return refused(name, new TypeError(`pontive: the tool "${name}"'s decision needs feature or lines`));
      const consume: RequireAndConsumeOptions = {
        ...common,
        feature: paid.feature,
        ...(quantity !== undefined ? { quantity } : {}),
        ...(paid.eventType ? { eventType: paid.eventType } : {}),
        ...(properties ? { properties } : {}),
      };
      const decided = await withApproval(() => transactions.requireAndConsume(principal, consume));
      if ("result" in decided) return decided.result;
      return run();
    }

    const hold: RequireAndHoldOptions = {
      ...common,
      lines,
      ...(paid.holdTtl !== undefined ? { holdTtl: paid.holdTtl } : {}),
      ...(paid.estimateMargin !== undefined ? { estimateMargin: paid.estimateMargin } : {}),
    };
    const decided = await withApproval<HeldCall>(() => transactions.requireAndHold(principal, hold));
    if ("result" in decided) return decided.result;
    const held = decided.value;
    let result: unknown;
    try {
      result = await run();
    } catch (err) {
      void held.release();
      throw err;
    }
    if ((result as { isError?: unknown } | undefined)?.isError === true) void held.release();
    else void held.settle(paid.usage?.(result, args) ?? lines.map(settledAsHeld));
    return result;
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

/** The InteractionRequiredError an error is, or wraps as its `cause`. */
function interactionOf(err: unknown): InteractionRequiredError | undefined {
  for (let e = err, depth = 0; e && depth < 8; e = (e as { cause?: unknown }).cause, depth++) {
    if (e instanceof InteractionRequiredError) return e;
  }
  return undefined;
}

/** A held line, settled at what was held. */
function settledAsHeld(line: DecisionHoldLine): SettleLine {
  return { feature: line.feature, quantity: line.quantity, ...(line.properties ? { properties: line.properties } : {}) };
}

export { approvalToolError } from "./approval";
export { InteractionRequiredError, interactionToolError } from "./provider-tokens";
export { CallerError } from "./transactions/errors";
export { decisionToolError } from "./transactions/respond";
export { IDEMPOTENCY_KEY_ARGUMENT, sessionTransactionId, toolTransactionId } from "./transactions/call";
