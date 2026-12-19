import { describe, expect, it } from "vitest";

import { AI } from "../ai/client";
import { PontiveAPIError, PontiveConnectionError } from "../management/errors";
import type {
  ConsumeEntitlementRequest,
  ConsumeEntitlementResponse,
  CreateHoldRequest,
  CreateHoldResponse,
  Hold,
  ReleaseHoldByTransactionRequest,
  SettleHoldRequest,
  SettleHoldResponse,
  SettleLineInput,
} from "../management/generated/types";
import { OnUnavailableMemory, type Payer } from "./availability";
import { BackgroundQueue } from "./background";
import { HoldLinesInvalidError, HoldSettler, lateRecords, type HoldsApi } from "./holds";

/**
 * The late write after a billing outage against a fake billing that keeps
 * usage events as billing-svc does (pontive-spec 39, *Record-only*; 57 §7.5):
 * one event per transaction id in the instance; a settle's line, and an
 * expiry's, recorded under `{transaction_id}:{n}`, n the held line's place,
 * each matched to the first held line of its feature not yet taken; a line
 * whose id holds an event already records nothing again and answers that
 * event; a release records nothing and closes the hold. So a hold that landed
 * while its answer was lost records each line once, and, released once every
 * line is recorded, never expires at its estimate.
 */

interface StoredEvent {
  id: string;
  feature: string;
  quantity: number;
  properties: Record<string, unknown>;
}

interface FakeHold {
  id: string;
  transactionId: string;
  status: "held" | "settled" | "released" | "expired";
  lines: { feature: string; quantity: number; properties: Record<string, unknown> }[];
}

class FakeBilling {
  readonly events = new Map<string, StoredEvent>();
  readonly holds: FakeHold[] = [];
  /** The hold is made, and its answer lost. */
  loseHoldAnswers = false;
  /** Record-only consumes refused, by transaction id. */
  readonly refuse = new Set<string>();
  releases = 0;
  private ids = 0;

  /** Stores the event unless its transaction id holds one already: ON CONFLICT DO NOTHING. */
  private store(transactionId: string, e: Omit<StoredEvent, "id">): string {
    const prior = this.events.get(transactionId);
    if (prior) return prior.id;
    const id = `usage_${++this.ids}`;
    this.events.set(transactionId, { id, ...e });
    return id;
  }

  /** What the period's usage of a feature is: the sum of its events. */
  used(feature: string): number {
    return [...this.events.values()].filter((e) => e.feature === feature).reduce((sum, e) => sum + e.quantity, 0);
  }

  readonly api: HoldsApi = {
    create: async (body: CreateHoldRequest): Promise<CreateHoldResponse> => {
      const hold: FakeHold = {
        id: `hold_${this.holds.length + 1}`,
        transactionId: body.transaction_id!,
        status: "held",
        lines: (body.lines ?? []).map((l) => ({ feature: l.feature!, quantity: Number(l.quantity), properties: (l.properties ?? {}) as Record<string, unknown> })),
      };
      this.holds.push(hold);
      if (this.loseHoldAnswers) throw new PontiveConnectionError("the hold's answer was lost");
      return {
        object: "entitlement_hold",
        allowed: true,
        reason: null,
        feature: null,
        limit: null,
        hold: { hold_id: hold.id, status: "held", expires_at: new Date(Date.now() + 600_000).toISOString(), lines: [] },
        near_limit: false,
        replayed: false,
        warnings: [],
        on_unavailable: Object.fromEntries(hold.lines.map((l) => [l.feature, "allow"])),
      } as CreateHoldResponse;
    },
    settle: async (holdId: string, body: SettleHoldRequest): Promise<SettleHoldResponse> => {
      const hold = this.holds.find((h) => h.id === holdId)!;
      if (hold.status !== "held") throw new PontiveAPIError(409, new Headers(), { error: { code: "hold_closed" } });
      const taken = new Set<number>();
      const eventIds: string[] = [];
      for (const line of body.lines ?? []) {
        const n = hold.lines.findIndex((h, i) => !taken.has(i) && h.feature === line.feature);
        taken.add(n);
        if (Number(line.quantity) === 0) continue;
        eventIds.push(
          this.store(`${hold.transactionId}:${n + 1}`, {
            feature: line.feature!,
            quantity: Number(line.quantity),
            properties: { ...hold.lines[n]!.properties, ...(line.properties as Record<string, unknown>) },
          }),
        );
      }
      hold.status = "settled";
      return { object: "hold_settlement", hold: null, event_ids: eventIds } as unknown as SettleHoldResponse;
    },
    release: async (): Promise<Hold> => ({}) as Hold,
    releaseByTransaction: async (body: ReleaseHoldByTransactionRequest): Promise<Hold> => {
      this.releases++;
      const hold = this.holds.findLast((h) => h.transactionId === body.transaction_id);
      if (!hold) throw new PontiveAPIError(404, new Headers(), { error: { code: "hold_not_found" } });
      if (hold.status === "held") hold.status = "released";
      if (hold.status !== "released") throw new PontiveAPIError(409, new Headers(), { error: { code: "hold_closed" } });
      return {} as Hold;
    },
  };

  /** The sweep: each held line at its held quantity, marked estimated. */
  expire(holdId: string): void {
    const hold = this.holds.find((h) => h.id === holdId)!;
    if (hold.status !== "held") return;
    hold.lines.forEach((l, i) =>
      this.store(`${hold.transactionId}:${i + 1}`, { feature: l.feature, quantity: l.quantity, properties: { ...l.properties, estimated: true } }),
    );
    hold.status = "expired";
  }

  readonly consume = async (body: ConsumeEntitlementRequest): Promise<ConsumeEntitlementResponse> => {
    if (!body.record_only) throw new Error("the late write sends record-only consumes only");
    if (this.refuse.has(body.transaction_id!)) {
      throw new PontiveAPIError(422, new Headers(), { error: { code: "schema_mismatch", message: "the event does not fit its schema" } });
    }
    const replayed = this.events.has(body.transaction_id!);
    const id = this.store(body.transaction_id!, {
      feature: body.feature!,
      quantity: Number(body.quantity ?? 1),
      properties: (body.properties ?? {}) as Record<string, unknown>,
    });
    return {
      object: "entitlement_consumption",
      allowed: true,
      reason: null,
      value: null,
      limit: null,
      event_id: id,
      replayed,
      warnings: [],
      explanation: null,
      on_unavailable: "allow",
      customer_id: "cus_acme",
    };
  };
}

const payer: Payer = { organizationId: "org_acme" };
const hold: CreateHoldRequest = {
  subject: { type: "organization", id: "org_acme" },
  transaction_id: "tx_9",
  lines: [
    { feature: "in", quantity: "1200", estimated: true, event_type: "llm_call", properties: { model: "m", call: true } },
    { feature: "out", quantity: "1024", event_type: "llm_call", properties: { model: "m" } },
  ],
  actor: { type: "agent", id: "agt_research" },
};
const settled: SettleLineInput[] = [
  { feature: "in", quantity: "812", properties: { request_id: "req_1" } },
  { feature: "out", quantity: "301" },
];

function settler(billing: FakeBilling) {
  const errors: unknown[] = [];
  const queue = new BackgroundQueue({ sleep: async () => {} });
  const s = new HoldSettler(billing.api, queue, new OnUnavailableMemory(), billing.consume);
  const terms = { until: Date.now() + 60_000, onError: (e: unknown) => errors.push(e) };
  return { s, queue, errors, terms };
}

describe("the late write: record-only consumes under a settle's ids", () => {
  it("names each line's id, event type and properties as billing's settle records them", () => {
    expect(lateRecords(payer, hold, settled)).toEqual([
      {
        subject: { type: "organization", id: "org_acme" },
        feature: "in",
        quantity: "812",
        transaction_id: "tx_9:1",
        event_type: "llm_call",
        properties: { model: "m", call: true, request_id: "req_1" },
        actor: { type: "agent", id: "agt_research" },
        record_only: true,
      },
      {
        subject: { type: "organization", id: "org_acme" },
        feature: "out",
        quantity: "301",
        transaction_id: "tx_9:2",
        event_type: "llm_call",
        properties: { model: "m" },
        actor: { type: "agent", id: "agt_research" },
        record_only: true,
      },
    ]);
  });

  it("refuses a line the hold lacks, as billing's settle does, records nothing and releases nothing", async () => {
    const billing = new FakeBilling();
    await billing.api.create(hold);
    const { s, errors, terms } = settler(billing);
    await s.recordHeld(payer, hold, [...settled, { feature: "out", quantity: "1" }], terms);
    expect(errors).toEqual([expect.any(HoldLinesInvalidError)]);
    expect(billing.events.size).toBe(0);
    expect(billing.holds[0]!.status).toBe("held");
    expect(() => lateRecords(payer, hold, [{ feature: "other", quantity: "1" }])).toThrow(HoldLinesInvalidError);
  });

  it("releases a hold that landed once every line is recorded: a settle with no input never expires at the input's estimate", async () => {
    const billing = new FakeBilling();
    await billing.api.create(hold);
    const { s, errors, terms } = settler(billing);

    // No input used, as under a full cache hit: held line 1, which carries the call marker, records nothing.
    await s.recordHeld(payer, hold, [{ feature: "in", quantity: "0" }, { feature: "out", quantity: "301", properties: { call: true } }], terms);
    billing.expire("hold_1");

    expect(errors).toEqual([]);
    expect(billing.holds[0]!.status).toBe("released");
    expect(billing.used("in")).toBe(0);
    expect(billing.used("out")).toBe(301);
    expect([...billing.events.keys()]).toEqual(["tx_9:2"]);
    expect([...billing.events.values()].filter((e) => e.properties.call === true)).toHaveLength(1);
  });

  it("leaves the hold to expire, the backstop, when billing refuses a line, and reports it", async () => {
    const billing = new FakeBilling();
    await billing.api.create(hold);
    billing.refuse.add("tx_9:2");
    const { s, errors, terms } = settler(billing);

    await s.recordHeld(payer, hold, settled, terms);
    expect(errors).toEqual([expect.objectContaining({ code: "schema_mismatch" })]);
    expect(billing.releases).toBe(0);
    expect(billing.holds[0]!.status).toBe("held");

    // The expiry records the refused line at its held amount, and nothing again over the recorded one.
    billing.expire("hold_1");
    expect(billing.used("in")).toBe(812);
    expect(billing.used("out")).toBe(1024);
    expect(billing.events.size).toBe(2);
  });

  it("billing's settle and expiry answer the record-only events: a hold closed after them records each line once", async () => {
    for (const close of ["settle", "expire"] as const) {
      const billing = new FakeBilling();
      await billing.api.create(hold);
      const records = lateRecords(payer, hold, settled);
      const ids = [];
      for (const r of records) ids.push((await billing.consume(r)).event_id);

      if (close === "settle") expect((await billing.api.settle("hold_1", { lines: settled })).event_ids).toEqual(ids);
      else billing.expire("hold_1");

      expect(billing.used("in")).toBe(812);
      expect(billing.used("out")).toBe(301);
      expect(billing.events.size).toBe(2);
    }
  });

  it("a late write sent again, or after a hold that expired first, is answered by the stored events and hold_closed is no error", async () => {
    const billing = new FakeBilling();
    await billing.api.create(hold);
    billing.expire("hold_1");
    const { s, errors, terms } = settler(billing);

    await s.recordHeld(payer, hold, settled, terms);
    await s.recordHeld(payer, hold, settled, terms);

    // The expiry recorded the held amounts first: those stand, once.
    expect(errors).toEqual([]);
    expect(billing.used("in")).toBe(1200);
    expect(billing.used("out")).toBe(1024);
    expect(billing.events.size).toBe(2);
  });

  it("with no hold landed, the release's hold_not_found is no error", async () => {
    const billing = new FakeBilling();
    const { s, errors, terms } = settler(billing);
    await s.recordHeld(payer, hold, settled, terms);
    expect(errors).toEqual([]);
    expect(billing.releases).toBe(1);
    expect(billing.used("in") + billing.used("out")).toBe(1113);
  });

  it("in consume mode, one record-only consume under the plain transaction_id answers a consume that landed", async () => {
    const billing = new FakeBilling();
    const landed = await billing.consume({ subject: hold.subject, feature: "ai_credits", quantity: "12", transaction_id: "tx_7", record_only: true });
    const { s, errors, terms } = settler(billing);
    const sent: ConsumeEntitlementRequest[] = [];
    const spy = new HoldSettler(billing.api, new BackgroundQueue(), new OnUnavailableMemory(), async (body) => {
      sent.push(body);
      return billing.consume(body);
    });

    await spy.recordConsume(payer, { subject: hold.subject, feature: "ai_credits", quantity: "12", transaction_id: "tx_7" }, terms);
    await s.recordConsume(payer, { subject: hold.subject, feature: "ai_credits", quantity: "12", transaction_id: "tx_7" }, terms);

    expect(sent).toEqual([{ subject: hold.subject, feature: "ai_credits", quantity: "12", transaction_id: "tx_7", record_only: true }]);
    expect(errors).toEqual([]);
    expect(billing.events.get("tx_7")?.id).toBe(landed.event_id);
    expect(billing.used("ai_credits")).toBe(12);
  });

  it("the metered client, its hold's answer lost, records the call once and releases the hold before it can expire", async () => {
    for (const usage of [
      { input_tokens: 120, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 42 },
      // A full cache hit: no input and no cache write, which the hold held at its estimate and at 1.
      { input_tokens: 0, cache_read_input_tokens: 300, cache_creation_input_tokens: 0, output_tokens: 42 },
    ]) {
      const billing = new FakeBilling();
      billing.loseHoldAnswers = true;
      const memory = new OnUnavailableMemory();
      for (const f of ["llm_input_tokens", "llm_cached_input_tokens", "llm_cache_write_tokens", "llm_output_tokens"])
        memory.remember({ customerId: "cus_acme" }, f, "allow");
      const ai = new AI({
        holds: billing.api,
        consume: billing.consume,
        memory,
        queue: new BackgroundQueue({ sleep: async () => {} }),
        sleep: async () => {},
        newId: () => "llm_1",
      });
      const message = { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Hi" }], usage };
      const provider = (async () => Response.json(message)) as typeof fetch;

      const res = await ai.forCustomer("cus_acme").fetch({ preset: "ai_credits_starter", fetch: provider })("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1024, messages: [{ role: "user", content: "Hello" }] }),
      });
      expect(res.status).toBe(200);
      await ai.flush();
      // The hold billing made while its answer was lost is released, so its expiry records nothing.
      expect(billing.holds.map((h) => h.status)).toEqual(["released"]);
      billing.expire("hold_1");

      expect(billing.used("llm_input_tokens")).toBe(usage.input_tokens);
      expect(billing.used("llm_cached_input_tokens")).toBe(usage.cache_read_input_tokens);
      expect(billing.used("llm_cache_write_tokens")).toBe(usage.cache_creation_input_tokens);
      expect(billing.used("llm_output_tokens")).toBe(42);
      expect([...billing.events.values()].filter((e) => e.properties.call === true)).toHaveLength(1);
    }
  });
});
