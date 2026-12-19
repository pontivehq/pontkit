import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";

import { InteractionRequiredError } from "./provider-tokens";
import type { Principal, ResourceServer } from "./resource-server";
import { PRINCIPAL_KEY, withToolScopes } from "./resource-server-mcp";

/** An MCP test server whose tool needs a provider token (pontive-spec 62 §9): the link elicited, or the tool error. */

const V = JSON.parse(readFileSync(new URL("./testdata/provider-token-vectors.json", import.meta.url), "utf8")) as {
  vectors: { name: string; request: { app_id: string; connection: string }; throws?: Record<string, unknown> & { type: string } }[];
};
const interactions = V.vectors.filter((v) => v.throws?.type === "interaction_required");
const withLink = interactions.filter((v) => v.throws!.interaction_uri);
const linkless = interactions.find((v) => !v.throws!.interaction_uri)!;
const approval = withLink.find((v) => v.throws!.reason === "approval_required")!;
const notConnected = withLink.find((v) => v.throws!.reason === "account_not_connected")!;

const errorOf = (v: (typeof interactions)[number]) => {
  const t = v.throws as unknown as {
    status: number;
    reason: string;
    interaction_uri: string | null;
    missing_scopes: string[];
    approval_request_id: string | null;
  };
  return new InteractionRequiredError({
    reason: t.reason,
    ...(t.interaction_uri ? { interactionUri: t.interaction_uri } : {}),
    missingScopes: t.missing_scopes,
    ...(t.approval_request_id ? { approvalRequestId: t.approval_request_id } : {}),
    appId: v.request.app_id,
    connection: v.request.connection,
    status: t.status,
  });
};

/** A resource server that lets every tool call through: the gate is not what these tests are about. */
const rs = {
  authorizeToolCall: vi.fn(async () => undefined),
  logger: { warn: vi.fn() },
} as unknown as ResourceServer;
const principal = { token: "at", clientId: "agt_calendar", scopes: ["calendar:read"], sub: "user_ann" } as unknown as Principal;

async function connected(
  handler: () => Promise<{ content: { type: "text"; text: string }[] }>,
  opts: { elicitation?: boolean; answer?: "accept" | "decline" | "cancel"; fail?: boolean } = {},
) {
  const server = withToolScopes(new McpServer({ name: "calendar", version: "1.0.0" }), rs);
  const tool = vi.fn(handler);
  server.registerTool("read_calendar", { description: "Read the user's calendar" }, tool);

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const info = { token: "at", clientId: "agt_calendar", scopes: ["calendar:read"], extra: { [PRINCIPAL_KEY]: principal } };
  const send = clientSide.send.bind(clientSide);
  clientSide.send = (message, options) => send(message, { ...options, authInfo: info });
  await server.connect(serverSide);

  const client = new Client({ name: "c", version: "1.0.0" }, { capabilities: opts.elicitation ? { elicitation: { url: {} } } : {} });
  const elicited: Record<string, unknown>[] = [];
  if (opts.elicitation) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      elicited.push(request.params as Record<string, unknown>);
      if (opts.fail) throw new Error("the client could not open it");
      return { action: opts.answer ?? "accept" };
    });
  }
  await client.connect(clientSide);
  const call = async () =>
    (await client.callTool({ name: "read_calendar", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
  return { call, tool, elicited };
}

const events = { content: [{ type: "text" as const, text: "3 events tomorrow" }] };

describe("withToolScopes and a provider token's InteractionRequiredError (pontive-spec 62 §9)", () => {
  it.each(withLink.map((v) => [v.name, v] as const))(
    "%s: elicits the link when the client declares URL elicitation, then runs the tool once more",
    async (_, v) => {
      let n = 0;
      const { call, tool, elicited } = await connected(
        async () => {
          if (n++ === 0) throw errorOf(v);
          return events;
        },
        { elicitation: true },
      );
      const result = await call();
      expect(result.isError).toBeFalsy();
      expect(result.content[0]!.text).toBe("3 events tomorrow");
      expect(tool).toHaveBeenCalledTimes(2);
      expect(elicited).toEqual([
        {
          mode: "url",
          message: v.throws!.elicitation_message,
          url: v.throws!.interaction_uri,
          elicitationId: v.throws!.approval_request_id ?? expect.any(String),
        },
      ]);
    },
  );

  it.each(interactions.map((v) => [v.name, v] as const))("%s: answers the vectors' tool error when the client cannot elicit", async (_, v) => {
    const { call, tool } = await connected(async () => {
      throw errorOf(v);
    });
    const result = await call();
    expect(result).toEqual({ content: [{ type: "text", text: v.throws!.tool_error }], isError: true });
    expect(tool).toHaveBeenCalledOnce();
  });

  it("names the approval request as the elicitation's id", async () => {
    let n = 0;
    const { call, elicited } = await connected(
      async () => {
        if (n++ === 0) throw errorOf(approval);
        return events;
      },
      { elicitation: true },
    );
    await call();
    expect(elicited[0]!.elicitationId).toBe(approval.throws!.approval_request_id);
  });

  it("does not elicit a link it does not have", async () => {
    const { call, elicited } = await connected(
      async () => {
        throw errorOf(linkless);
      },
      { elicitation: true },
    );
    expect((await call()).content[0]!.text).toBe(linkless.throws!.tool_error);
    expect(elicited).toEqual([]);
  });

  it.each([["declines", { answer: "decline" as const }], ["cancels", { answer: "cancel" as const }], ["fails", { fail: true }]])(
    "answers the tool error without a retry when the client %s",
    async (_, opts) => {
      const { call, tool } = await connected(
        async () => {
          throw errorOf(notConnected);
        },
        { elicitation: true, ...opts },
      );
      expect(await call()).toEqual({ content: [{ type: "text", text: notConnected.throws!.tool_error }], isError: true });
      expect(tool).toHaveBeenCalledOnce();
    },
  );

  it("retries only once: a second InteractionRequiredError is the tool error", async () => {
    const { call, tool, elicited } = await connected(
      async () => {
        throw errorOf(notConnected);
      },
      { elicitation: true },
    );
    expect(await call()).toEqual({ content: [{ type: "text", text: notConnected.throws!.tool_error }], isError: true });
    expect(tool).toHaveBeenCalledTimes(2);
    expect(elicited).toHaveLength(1);
  });

  it("finds the error as another error's cause", async () => {
    const { call } = await connected(async () => {
      throw new Error("the calendar could not be read", { cause: errorOf(notConnected) });
    });
    expect((await call()).content[0]!.text).toBe(notConnected.throws!.tool_error);
  });

  it("leaves any other error to the SDK", async () => {
    const { call } = await connected(async () => {
      throw new Error("boom");
    });
    const result = await call();
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("boom");
  });
});
