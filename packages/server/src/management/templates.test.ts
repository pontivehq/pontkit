import { describe, expect, it } from "vitest";

import { Pontive } from "./index";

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

describe("catalog templates", () => {
  it("lists the templates, every page, and renders one for a create_only import", async () => {
    const template = {
      object: "catalog_template",
      key: "ai_credits_starter",
      version: "2026-12",
      name: "AI credits starter",
      description: "Prepaid AI credits",
      parameters: [],
      versions: ["2026-12"],
    };
    const document = { pontive_document: "billing-catalog/v1", template: { key: "ai_credits_starter", version: "2026-12" } };
    const { pontive, seen } = client((url) => {
      if (url.pathname.endsWith("/render")) return json(200, { document });
      if (url.pathname.endsWith("/import")) return json(200, { object: "catalog_import_plan", conflicts: [] });
      const page = Number(url.searchParams.get("page") ?? 1);
      return json(200, { object: "list", data: page === 1 ? [template] : [], pagination: { page, limit: 1, total: 1, has_more: false } });
    });

    const keys: string[] = [];
    for await (const t of pontive.billing.catalog.templates.list({ limit: 1 })) keys.push(t.key);
    expect(keys).toEqual(["ai_credits_starter"]);

    const rendered = await pontive.billing.catalog.templates.render("ai_credits_starter", { parameters: { key_prefix: "acme", currency: "EUR" } });
    expect(rendered.document).toEqual(document);
    await pontive.billing.catalog.import({ document: rendered.document, mode: "create_only", dry_run: true });

    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ["GET", "/v1/billing/catalog/templates", undefined],
      ["POST", "/v1/billing/catalog/templates/ai_credits_starter/render", { parameters: { key_prefix: "acme", currency: "EUR" } }],
      ["POST", "/v1/billing/catalog/import", { document, mode: "create_only", dry_run: true }],
    ]);
  });
});
