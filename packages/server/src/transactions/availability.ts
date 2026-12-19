/**
 * What a feature does while billing does not answer (pontive-spec 56 §5.8;
 * 39, *Latency, freshness and failure*; build plan U2).
 *
 * Every check, consume and hold answer names each feature's `on_unavailable`,
 * `allow` or `deny`. The SDK keeps the last value it saw per paying Customer
 * and feature, in memory, and applies it when billing does not answer. A
 * feature it has never seen for that Customer is denied: nothing is assumed
 * about a feature billing never described.
 */

/** Who pays, as the SDK names it: the Customer the caller passed, or the token's organization. */
export type Payer = { customerId: string } | { organizationId: string };

/** A feature's `on_unavailable`. */
export type OnUnavailable = "allow" | "deny";

/** The memory's key for a payer; an organization and its Customer are one-to-one, so either names one Customer. */
export function payerKey(payer: Payer): string {
  return "customerId" in payer ? `customer:${payer.customerId}` : `organization:${payer.organizationId}`;
}

/** The payer of a call: the `customerId` passed wins over the token's organization (pontive-spec 33, *Who pays, by token*). */
export function payerOf(customerId: string | undefined, organizationId: string | undefined): Payer | undefined {
  if (customerId) return { customerId };
  if (organizationId) return { organizationId };
  return undefined;
}

/** The payer as an entitlement request names it: `customer_id`, or `subject` for the organization's own Customer. */
export function wirePayer(payer: Payer): { customer_id: string } | { subject: { type: "organization"; id: string } } {
  return "customerId" in payer ? { customer_id: payer.customerId } : { subject: { type: "organization", id: payer.organizationId } };
}

const MAX_ENTRIES = 10_000;

/**
 * The last `on_unavailable` seen per payer and feature. Bounded: past 10,000
 * entries the oldest is forgotten, and a forgotten feature is denied again
 * until billing answers for it.
 *
 * @internal Shared by `pontive.entitlements.fromToken`, `pontive.transactions`
 * and the metered client.
 */
export class OnUnavailableMemory {
  private readonly entries = new Map<string, OnUnavailable>();

  /**
   * Records what an answer says: a check's or consume's `on_unavailable`
   * (one feature), or a hold's map by feature. A null or unknown value
   * changes nothing.
   */
  remember(payer: Payer | undefined, feature: string | undefined, value: unknown): void {
    if (!payer || !feature || (value !== "allow" && value !== "deny")) return;
    const key = `${payerKey(payer)}\u0000${feature}`;
    this.entries.delete(key);
    if (this.entries.size >= MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, value);
  }

  /** Records every feature of a hold's `on_unavailable` map. */
  rememberAll(payer: Payer | undefined, byFeature: unknown): void {
    if (!byFeature || typeof byFeature !== "object") return;
    for (const [feature, value] of Object.entries(byFeature as Record<string, unknown>)) this.remember(payer, feature, value);
  }

  /**
   * Records the `on_unavailable` an entitlement answer carries: a string for
   * a check or a consume of `feature`, a map by feature for a hold.
   */
  rememberAnswer(payer: Payer | undefined, feature: string | undefined, answer: unknown): void {
    if (!answer || typeof answer !== "object") return;
    const value = (answer as { on_unavailable?: unknown }).on_unavailable;
    if (value && typeof value === "object") this.rememberAll(payer, value);
    else this.remember(payer, feature, value);
  }

  /** The last value seen for the payer's feature, or undefined when none was. */
  get(payer: Payer, feature: string): OnUnavailable | undefined {
    return this.entries.get(`${payerKey(payer)}\u0000${feature}`);
  }

  /** Whether billing's silence lets the call go ahead: every feature last seen `allow` for this payer. */
  allows(payer: Payer | undefined, features: readonly string[]): boolean {
    if (!payer || features.length === 0) return false;
    return features.every((feature) => this.get(payer, feature) === "allow");
  }
}
