import type { EffectiveAgentLimit } from "./generated/types";

/**
 * Installed agents as billing counts them and organizations cap them
 * (pontive-spec 57 §6.1 to §6.7): the `agents` quantity mode, the agents
 * filter, and the installed-agent limits in force.
 *
 * - **The `agents` quantity mode.** A package's or contract's subscription
 *   in mode `agents` bills one unit per agent installed in the
 *   organization that its filter matches, raised to `min` and capped at
 *   `max`; it is never given a quantity. {@link agentsQuantity} writes one.
 * - **`agent_limits`.** A Customer's access lists one `{ agents, limit }` per
 *   capped filter, which billing writes to the organization as its `billing`
 *   installed-agent limits. An organization answers its limits by source in
 *   `agent_limits` and those in force, each with its `count`, in
 *   `agent_limit_effective`. {@link agentLimitReached} reads them.
 * - **`installed_agent_limit_reached`.** An install, an organization agent's
 *   creation or a resume past a limit is refused `409`, thrown as
 *   `InstalledAgentLimitReachedError` with the limit's filter and limit.
 */

/** Whose agents a filter counts: the instance's, organizations' own, or both. */
export type AgentDefiner = "instance" | "organization" | "any";

/** How a subscription's quantity is kept: set by the client, or counted from the organization's members or agents. */
export type QuantityMode = "quantity_only" | "members" | "agents";

/**
 * The agents a subscription counts or a limit caps: those of its definer,
 * narrowed by `keys` to the instance agents with one of those keys, or by
 * `except_keys` to every agent of the definer but those.
 */
export interface AgentFilter {
  definer: AgentDefiner;
  /** At most 20 agent keys, only with definer `instance`. */
  keys?: string[];
  /**
   * The keys a keyless filter leaves out, those its package's keyed filters
   * name. Billing writes it on a contract's subscription and a limit; never
   * set it in a package or a contract's input.
   */
  except_keys?: string[];
}

/** An agent as a filter reads it: who defined it and, for an instance agent, its key. */
export interface AgentRef {
  /** An installation's `definer`. */
  definer: "instance" | "organization";
  /** An instance agent's `key`, an installation's `agent_key`; null for an organization agent. */
  key?: string | null;
}

/** A subscription's quantity in mode `agents`, as a package or a contract takes it. */
export interface AgentsQuantityInput {
  mode: "agents";
  agents: { definer: AgentDefiner; keys?: string[] };
  /** A decimal: the billed quantity is never below it. */
  min?: string;
  /** A decimal: the billed quantity is never above it, and an organization past it is refused further installs. */
  max?: string;
}

const decimal = (v: number | string | undefined): string | undefined => (v === undefined ? undefined : String(v));

/**
 * The quantity of a subscription billed per installed agent: mode `agents`
 * and its filter, with `min` and `max`. A `max` caps the organization's
 * installs too, through the Customer's `agent_limits`.
 *
 * ```ts
 * await pontive.billing.packages.create({
 *   key: "team",
 *   subscriptions: [{
 *     product_id: researchAgent.id, collection: "advance", billing_frequency: "monthly",
 *     quantity: agentsQuantity({ definer: "instance", keys: ["research"] }, { max: 5 }),
 *   }],
 *   …
 * });
 * ```
 */
export function agentsQuantity(
  agents: { definer: AgentDefiner; keys?: string[] },
  bounds: { min?: number | string; max?: number | string } = {},
): AgentsQuantityInput {
  if (!agents || !["instance", "organization", "any"].includes(agents.definer)) {
    throw new TypeError("pontive: agents.definer must be instance, organization or any");
  }
  if (agents.keys?.length && agents.definer !== "instance") throw new TypeError("pontive: agents.keys needs definer instance");
  const min = decimal(bounds.min);
  const max = decimal(bounds.max);
  return {
    mode: "agents",
    agents: { definer: agents.definer, ...(agents.keys?.length ? { keys: [...agents.keys] } : {}) },
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
  };
}

/**
 * Whether a filter counts the agent, as identity and billing count it: its
 * definer matches, or the filter's is `any`; with `keys`, only an instance
 * agent whose key is listed; with `except_keys`, any agent of the definer
 * but one whose key is listed, an agent with no key counted.
 */
export function agentFilterMatches(filter: { definer: string; keys?: string[] | null; except_keys?: string[] | null }, agent: AgentRef): boolean {
  if (filter.definer !== "any" && filter.definer !== agent.definer) return false;
  const key = agent.key ?? null;
  if (filter.keys?.length) return agent.definer === "instance" && key !== null && filter.keys.includes(key);
  if (filter.except_keys?.length && key !== null && filter.except_keys.includes(key)) return false;
  return true;
}

/**
 * The installed-agent limit in force that would refuse installing `agent`,
 * or null when none would: the first limit whose filter counts the agent and
 * whose `count` has reached its `limit`. Pass an organization's
 * `agent_limit_effective`, from `organizations.get` or
 * `organizations.getAgentLimits`. It reads an agent not yet installed in
 * the organization: one installed already, on the organization or one of its
 * resources, is counted once and is never refused again.
 *
 * ```ts
 * const { agent_limit_effective } = await pontive.organizations.getAgentLimits(org);
 * const full = agentLimitReached(agent_limit_effective, { definer: "instance", key: "research" });
 * if (full) return `This organization has ${full.count} of ${full.limit} research agents`;
 * ```
 */
export function agentLimitReached(effective: EffectiveAgentLimit[] | null | undefined, agent: AgentRef): EffectiveAgentLimit | null {
  for (const limit of effective ?? []) {
    if (!limit.agents || limit.limit === undefined) continue;
    if (agentFilterMatches(limit.agents, agent) && (limit.count ?? 0) >= limit.limit) return limit;
  }
  return null;
}
