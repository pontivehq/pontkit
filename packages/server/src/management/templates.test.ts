import { describe, expect, it } from "vitest";

import { EffectiveAtBeforeRatesError, Pontive, UnprocessableEntityError } from "./index";
import type { CatalogImportPlan, CatalogTemplateImport } from "./index";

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
    const document = {
      pontive_document: "billing-catalog/v1",
      template: { key: "ai_credits_starter", version: "2026-12", parameters: { key_prefix: "acme", currency: "EUR", markup: "0.3" } },
    };
    const { pontive, seen } = client((url) => {
      if (url.pathname.endsWith("/preview")) return json(200, { document });
      if (url.pathname.endsWith("/import")) return json(200, { object: "catalog_import_plan", conflicts: [] });
      const page = Number(url.searchParams.get("page") ?? 1);
      return json(200, { object: "list", data: page === 1 ? [template] : [], pagination: { page, limit: 1, total: 1, has_more: false } });
    });

    const keys: string[] = [];
    for await (const t of pontive.billing.catalog.templates.list({ limit: 1 })) keys.push(t.key);
    expect(keys).toEqual(["ai_credits_starter"]);

    const rendered = await pontive.billing.catalog.templates.preview("ai_credits_starter", { parameters: { key_prefix: "acme", currency: "EUR" } });
    expect(rendered.document).toEqual(document);
    await pontive.billing.catalog.import({ document: rendered.document, mode: "create_only", dry_run: true });

    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ["GET", "/v1/billing/catalog/templates", undefined],
      ["POST", "/v1/billing/catalog/templates/ai_credits_starter/preview", { parameters: { key_prefix: "acme", currency: "EUR" } }],
      ["POST", "/v1/billing/catalog/import", { document, mode: "create_only", dry_run: true }],
    ]);
  });
});

describe("an import by template reference", () => {
  const parameters = { key_prefix: "acme", currency: "EUR", markup: "0.3", credit_price: "0.01" };
  const plan = (dryRun: boolean): CatalogImportPlan => ({
    object: "catalog_import_plan",
    dry_run: dryRun,
    effective_at: "2026-12-17T00:00:00Z",
    created: [{ kind: "product", key: "acme_llm_tokens", fields: [] }],
    changed: [],
    unchanged: [],
    absent: [],
    conflicts: [],
    template: { key: "ai_credits_starter", version: "2026-12", parameters },
  });

  it("dry runs the latest version, then applies the version the plan echoes", async () => {
    const { pontive, seen } = client((_url, body) => json(200, plan((body as { dry_run?: boolean }).dry_run !== false)));

    const template = { key: "ai_credits_starter", parameters: { key_prefix: "acme", currency: "EUR" } };
    const dry = await pontive.billing.catalog.import({ template, mode: "create_only" });
    expect(dry.template).toEqual({ key: "ai_credits_starter", version: "2026-12", parameters });
    const applied = await pontive.billing.catalog.import({
      template: { ...template, version: dry.template!.version },
      mode: "create_only",
      dry_run: false,
    });
    expect(applied.dry_run).toBe(false);

    expect(seen.map((s) => [s.method, s.url.pathname, s.body])).toEqual([
      ["POST", "/v1/billing/catalog/import", { template: { key: "ai_credits_starter", parameters: { key_prefix: "acme", currency: "EUR" } }, mode: "create_only" }],
      [
        "POST",
        "/v1/billing/catalog/import",
        { template: { key: "ai_credits_starter", version: "2026-12", parameters: { key_prefix: "acme", currency: "EUR" } }, mode: "create_only", dry_run: false },
      ],
    ]);
  });

  it("reads a version's parameters and the imports, and updates with the newest import's parameters for a key prefix", async () => {
    const record = (version: string, keyPrefix: string | null, markup: string): CatalogTemplateImport => ({
      object: "catalog_template_import",
      key: "ai_credits_starter",
      version,
      parameters: { ...parameters, key_prefix: keyPrefix ?? "", markup },
      key_prefix: keyPrefix,
      mode: "apply",
      source: "template",
      effective_at: `${version}-01T00:00:00Z`,
      created_at: `${version}-01T00:00:00Z`,
      actor: { type: "user", id: "user_1" },
    });
    const pages = [
      [record("2026-11", "beta", "0.5"), record("2026-11", "acme", "0.45")],
      [record("2026-10", "acme", "0.2")],
    ];
    const { pontive, seen } = client((url, body) => {
      if (url.pathname.includes("/versions/")) {
        return json(200, { object: "catalog_template_version", key: "ai_credits_starter", version: "2026-11", name: "AI credits starter", description: "", parameters: [] });
      }
      if (url.pathname.endsWith("/imports")) {
        const page = Number(url.searchParams.get("page") ?? 1);
        return json(200, { object: "list", data: pages[page - 1] ?? [], pagination: { page, limit: 2, total: 3, total_pages: 2, has_more: page < 2 } });
      }
      return json(200, plan((body as { dry_run?: boolean }).dry_run !== false));
    });

    const version = await pontive.billing.catalog.templates.getVersion("ai_credits_starter", "2026-11");
    expect(version).toMatchObject({ object: "catalog_template_version", version: "2026-11" });

    // The imports are newest first: the first under the key prefix is the one to reuse.
    let previous: CatalogTemplateImport | undefined;
    for await (const r of pontive.billing.catalog.templates.listImports("ai_credits_starter", { limit: 2 })) {
      if (r.key_prefix === "acme") {
        previous = r;
        break;
      }
    }
    expect(previous).toMatchObject({ version: "2026-11", parameters: { markup: "0.45" } });

    const template = { key: "ai_credits_starter", parameters: previous!.parameters };
    const dry = await pontive.billing.catalog.import({ template });
    await pontive.billing.catalog.import({ template: { ...template, version: dry.template!.version }, dry_run: false });

    expect(seen.map((s) => [s.method, s.url.pathname, s.url.search, s.body])).toEqual([
      ["GET", "/v1/billing/catalog/templates/ai_credits_starter/versions/2026-11", "", undefined],
      ["GET", "/v1/billing/catalog/templates/ai_credits_starter/imports", "?limit=2", undefined],
      ["POST", "/v1/billing/catalog/import", "", { template: { key: "ai_credits_starter", parameters: previous!.parameters } }],
      ["POST", "/v1/billing/catalog/import", "", { template: { key: "ai_credits_starter", version: "2026-12", parameters: previous!.parameters }, dry_run: false }],
    ]);
  });

  it("raises effective_at_before_rates as its own class", async () => {
    const gap =
      "2026-11-20T00:00:00Z is earlier than the document's rates the import would append: rate card acme_ai_usd, product acme_llm_tokens, " +
      "from 2026-12-01T00:00:00Z. The rates in force would end at effective_at and nothing would price those series until the document's start; " +
      "use an effective_at at or after 2026-12-01T00:00:00Z";
    const { pontive } = client(() =>
      json(422, {
        error: {
          type: "validation_error",
          code: "effective_at_before_rates",
          param: "effective_at",
          message: `effective_at: ${gap}`,
          details: [{ field: "effective_at", message: gap }],
        },
      }),
    );
    const err = await pontive.billing.catalog
      .import({ template: { key: "ai_credits_starter", version: "2026-12", parameters: {} }, effective_at: "2026-11-20T00:00:00Z" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EffectiveAtBeforeRatesError);
    expect(err).toBeInstanceOf(UnprocessableEntityError);
    expect(err).toMatchObject({ status: 422, code: "effective_at_before_rates", param: "effective_at", name: "EffectiveAtBeforeRatesError" });
    expect((err as Error).message).toContain("at or after 2026-12-01T00:00:00Z");
  });
});
