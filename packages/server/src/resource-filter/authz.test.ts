import { describe, expect, it } from "vitest";
import { Pontive, PontiveAPIError, ResourceFilter, ResourceFilterError, type FilterRequest } from "../management";

const KEY = "pontive_sk_sandbox_us_abcdefghijklmnopqrstuvwxyz012345";

interface Seen {
  url: URL;
  headers: Headers;
  body: Record<string, unknown>;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 304 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function client(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const s = { url: new URL(String(input)), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    seen.push(s);
    return answer(s);
  }) as typeof fetch;
  return { pontive: new Pontive({ secretKey: KEY, fetch: fetchFn, env: {} }), seen };
}

const ALICE = {
  kind: "conditional",
  conditions: { subtrees: [{ type: "folder", external_id: "fin", include_self: false, roles: ["editor"] }], resources: [{ type: "doc", external_id: "doc-4", roles: ["viewer"] }] },
  more_actions: { "doc:update": { kind: "conditional", conditions: { subtrees: [{ type: "folder", external_id: "fin", include_self: false }] } } },
};

const request: FilterRequest = { subject: { type: "user", id: "user_alice" }, action: "doc:read", resource: { type: "doc" } };

describe("pontive.authz.filter", () => {
  it("asks the authz host and gives a filter with its ETag", async () => {
    const { pontive, seen } = client(() => json(200, ALICE, { etag: '"rf-1"', "cache-control": "private, max-age=30" }));
    const filter = await pontive.authz.filter(request);
    expect(filter).toBeInstanceOf(ResourceFilter);
    expect(filter.etag).toBe('"rf-1"');
    expect(filter.kind).toBe("conditional");
    expect(seen[0].url.pathname).toBe("/v1/resource-filters");
    expect(seen[0].url.host).toMatch(/^authz\./);
    expect(seen[0].body.action).toEqual({ name: "doc:read" });
    expect(seen[0].headers.get("if-none-match")).toBeNull();
    expect(filter.explain({ id: "doc-1", organization: "acct-7", ancestors: ["org:acct-7", "folder:fin"] }, "doc:update")).toEqual({
      matched: "subtree",
      entry: { type: "folder", external_id: "fin", include_self: false },
    });
  });

  it("sends the previous filter's ETag and keeps the previous filter on 304", async () => {
    let n = 0;
    const { pontive, seen } = client(() => (++n === 1 ? json(200, ALICE, { etag: '"rf-1"' }) : json(304, null, { etag: '"rf-1"' })));
    const first = await pontive.authz.filter(request);
    const again = await pontive.authz.filter({ ...request, action: { name: "doc:read" } }, { previous: first });
    expect(again).toBe(first);
    expect(seen[1].headers.get("if-none-match")).toBe('"rf-1"');
  });

  it("throws a 304 it has no previous filter for", async () => {
    const { pontive } = client(() => json(304, null));
    await expect(pontive.authz.filter(request)).rejects.toBeInstanceOf(PontiveAPIError);
  });

  it("gives a changed answer as a new filter with the new ETag", async () => {
    let n = 0;
    const { pontive } = client(() => (++n === 1 ? json(200, ALICE, { etag: '"rf-1"' }) : json(200, { kind: "none", reason: "principal_inactive" }, { etag: '"rf-2"' })));
    const first = await pontive.authz.filter(request);
    const next = await pontive.authz.filter(request, { previous: first });
    expect(next).not.toBe(first);
    expect(next.kind).toBe("none");
    expect(next.reason).toBe("principal_inactive");
    expect(next.etag).toBe('"rf-2"');
  });

  it("refuses an answer it cannot read", async () => {
    const { pontive } = client(() => json(200, { kind: "partial" }));
    await expect(pontive.authz.filter(request)).rejects.toMatchObject({ code: "unknown_kind" });
    await expect(pontive.authz.filter(request)).rejects.toBeInstanceOf(ResourceFilterError);
  });

  it("passes API refusals through", async () => {
    const { pontive } = client(() => json(400, { error: { code: "resource_type_not_found", message: "no such type" } }));
    await expect(pontive.authz.filter(request)).rejects.toMatchObject({ status: 400 });
  });

  it("keeps the generated authz calls", () => {
    const { pontive } = client(() => json(200, {}));
    expect(typeof pontive.authz.createResourceFilter).toBe("function");
    expect(typeof pontive.authz.evaluateAccess).toBe("function");
    expect(pontive.authz.roles).toBeDefined();
  });
});

describe("ResourceFilter.from", () => {
  it("reads an answer kept elsewhere, with no call", () => {
    const filter = ResourceFilter.from(ALICE as never, { etag: '"rf-1"' });
    expect(filter.etag).toBe('"rf-1"');
    expect(filter.action("doc:update").kind).toBe("conditional");
    expect(() => filter.action("doc:share")).toThrow(ResourceFilterError);
  });
});
