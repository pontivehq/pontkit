import { describe, expect, it } from "vitest";

import {
  agentFilterMatches,
  agentLimitReached,
  agentsQuantity,
  ConflictError,
  InstalledAgentLimitReachedError,
  Pontive,
  type CreateContractEditRequest,
  type EffectiveAgentLimit,
  type PackageSubscriptionInput,
  type SubscriptionInput,
} from "./index";

const KEY = "pontive_sk_sandbox_eu_abcdefghijklmnopqrstuvwxyz012345";

function client(answer: (url: URL, body: unknown) => Response) {
  const seen: { method: string; url: URL; body: unknown }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    seen.push({ method: init?.method ?? "GET", url, body });
    return answer(url, body);
  }) as typeof fetch;
  return { pontive: new Pontive({ secretKey: KEY, managementUrl: "https://api.test.example/v1", fetch: fetchFn, env: {} }), seen };
}

const json = (status: number, body: unknown) => Response.json(body, { status });

describe("installed_agent_limit_reached", () => {
  // management-api lists identity's details one entry per key, the filter as JSON and the limit as its digits (57 §6.5).
  const refusal = {
    error: {
      type: "conflict_error",
      code: "installed_agent_limit_reached",
      message: "the organization's installed-agent limit is reached: at most 3 instance agents",
      details: [
        { field: "agents", message: '{"definer":"instance","keys":["research"]}' },
        { field: "limit", message: "3" },
      ],
    },
  };

  it("is its own conflict, naming the limit's filter and limit", async () => {
    const { pontive } = client(() => json(409, refusal));
    const err = await pontive.organizations.createAgentInstallation("org_1", { agent_id: "agt_1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InstalledAgentLimitReachedError);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err).toMatchObject({ status: 409, code: "installed_agent_limit_reached", agents: { definer: "instance", keys: ["research"] }, limit: 3 });
  });

  it("leaves the filter and limit unset when the details do not name them", async () => {
    const { pontive } = client(() => json(409, { error: { code: "installed_agent_limit_reached", details: [{ field: "agents", message: "not json" }] } }));
    const err = (await pontive.organizations.resumeAgentInstallation("org_1", "inst_1").catch((e: unknown) => e)) as InstalledAgentLimitReachedError;
    expect(err).toBeInstanceOf(InstalledAgentLimitReachedError);
    expect(err.agents).toBeUndefined();
    expect(err.limit).toBeUndefined();
  });
});

describe("the agents quantity mode", () => {
  it("writes a subscription's quantity a package and a contract both take", () => {
    const quantity = agentsQuantity({ definer: "instance", keys: ["research"] }, { min: 1, max: "5" });
    expect(quantity).toEqual({ mode: "agents", agents: { definer: "instance", keys: ["research"] }, min: "1", max: "5" });
    const inPackage: PackageSubscriptionInput = { product_id: "prod_1", quantity };
    const inContract: SubscriptionInput = { product_id: "prod_1", quantity: agentsQuantity({ definer: "any" }) };
    expect(inPackage.quantity?.mode).toBe("agents");
    expect(inContract.quantity).toEqual({ mode: "agents", agents: { definer: "any" } });
    const edit: CreateContractEditRequest = { operations: [{ op: "add_subscription", subscription: { product_id: "prod_1", quantity } }] };
    expect(edit.operations).toHaveLength(1);
  });

  it("refuses a filter billing would refuse", () => {
    expect(() => agentsQuantity({ definer: "organization", keys: ["research"] })).toThrow(TypeError);
    expect(() => agentsQuantity({ definer: "everyone" as never })).toThrow(TypeError);
  });
});

describe("agent limits", () => {
  const research = { definer: "instance", key: "research" } as const;
  const writer = { definer: "instance", key: "writer" } as const;
  const own = { definer: "organization", key: null } as const;

  it("matches an agent as identity counts it", () => {
    expect(agentFilterMatches({ definer: "any" }, own)).toBe(true);
    expect(agentFilterMatches({ definer: "instance" }, own)).toBe(false);
    expect(agentFilterMatches({ definer: "organization" }, own)).toBe(true);
    expect(agentFilterMatches({ definer: "instance", keys: ["research"] }, research)).toBe(true);
    expect(agentFilterMatches({ definer: "instance", keys: ["research"] }, writer)).toBe(false);
    expect(agentFilterMatches({ definer: "instance", except_keys: ["research"] }, research)).toBe(false);
    expect(agentFilterMatches({ definer: "instance", except_keys: ["research"] }, writer)).toBe(true);
    // An agent with no key is counted by an except_keys filter.
    expect(agentFilterMatches({ definer: "any", except_keys: ["research"] }, own)).toBe(true);
  });

  it("finds the limit in force an install would pass", async () => {
    const effective: EffectiveAgentLimit[] = [
      { agents: { definer: "instance", keys: ["research"] }, limit: 2, count: 2 },
      { agents: { definer: "instance", except_keys: ["research"] }, limit: 10, count: 4 },
    ];
    const { pontive, seen } = client(() =>
      json(200, { object: "organization_agent_limits", organization_id: "org_1", agent_limits: { billing: [] }, agent_limit_effective: effective }),
    );
    const { agent_limit_effective } = await pontive.organizations.getAgentLimits("org_1");
    expect(seen[0]).toMatchObject({ method: "GET", url: new URL("https://api.test.example/v1/organizations/org_1/agent-limits") });
    expect(agentLimitReached(agent_limit_effective, research)).toEqual(effective[0]);
    expect(agentLimitReached(agent_limit_effective, writer)).toBeNull();
    expect(agentLimitReached(agent_limit_effective, own)).toBeNull();
    expect(agentLimitReached(undefined, research)).toBeNull();
  });

  it("replaces one source's limits", async () => {
    const { pontive, seen } = client(() => json(200, { id: "org_1" }));
    await pontive.organizations.replaceAgentLimits("org_1", "manual", { limits: [{ agents: { definer: "organization" }, limit: 3 }] });
    await pontive.organizations.deleteAgentLimits("org_1", "manual");
    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ["PUT", "/v1/organizations/org_1/agent-limits/manual", { limits: [{ agents: { definer: "organization" }, limit: 3 }] }],
      ["DELETE", "/v1/organizations/org_1/agent-limits/manual", undefined],
    ]);
  });
});
