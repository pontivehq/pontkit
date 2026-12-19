import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApprovalDeniedError } from "./approval";
import { CibaError, requestApproval, type RequestApprovalOptions } from "./ciba";
import { resetOidcCaches } from "./oidc";

const ISSUER = "https://acme.auth.us.pontive.app";

type Sent = { url: string; auth: string | null; form: URLSearchParams };

/** Discovery, bc-authorize and the token endpoint; `polls` are the token endpoint's answers in turn. */
class FakeIssuer {
  sent: Sent[] = [];
  started: () => Response = () => Response.json({ auth_req_id: "apr_1", expires_in: 600, interval: 5 });
  polls: (() => Response)[] = [];
  discovery: Record<string, unknown> = {
    issuer: ISSUER,
    token_endpoint: `${ISSUER}/oauth2/token`,
    jwks_uri: `${ISSUER}/oauth2/jwks`,
    backchannel_authentication_endpoint: `${ISSUER}/oauth2/bc-authorize`,
  };

  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json(this.discovery);
    this.sent.push({ url, auth: new Headers(init?.headers).get("authorization"), form: new URLSearchParams(init?.body as URLSearchParams) });
    if (url === `${ISSUER}/oauth2/bc-authorize`) return this.started();
    if (url === `${ISSUER}/oauth2/bc-authorize/cancel`) return new Response(null, { status: 200 });
    if (url === `${ISSUER}/oauth2/token`) {
      const next = this.polls.shift();
      return next ? next() : Response.json({ error: "authorization_pending" }, { status: 400 });
    }
    return new Response("not found", { status: 404 });
  };
}

const pending = () => Response.json({ error: "authorization_pending" }, { status: 400 });
const slowDown = () => Response.json({ error: "slow_down" }, { status: 400 });
const issued = () =>
  Response.json({
    access_token: "at",
    token_type: "Bearer",
    expires_in: 900,
    authorization_details: [{ type: "pontive_action", approval_request_id: "apr_1" }],
  });

let idp: FakeIssuer;
beforeEach(() => {
  resetOidcCaches();
  idp = new FakeIssuer();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const base = (): RequestApprovalOptions => ({
  issuer: `${ISSUER}/`,
  clientId: "agt_1",
  clientSecret: "s3cret",
  loginHint: "user_1",
  organizationId: "org_1",
  bindingMessage: "Pay INV-0042",
  action: { type: "permission", resourceType: "invoice", permission: "invoice_pay" },
  resource: { type: "invoice", id: "res_inv42" },
  summary: "Pay invoice INV-0042, $2,500.00 to Globex",
  details: { invoice: "INV-0042", amount: 2500.0, currency: "AUD" },
  requestedExpiry: 300,
  tokenResource: "https://api.acme.com",
  scope: ["invoices:write"],
  fetch: idp.fetch,
});

/** Runs requestApproval, letting the poll timers fire; the result or the error. */
async function run(options: RequestApprovalOptions): Promise<unknown> {
  let settled = false;
  const outcome = requestApproval(options)
    .then(
      (v) => v,
      (e: unknown) => e,
    )
    .finally(() => {
      settled = true;
    });
  while (!settled) await vi.advanceTimersByTimeAsync(1_000);
  return outcome;
}

describe("requestApproval (CIBA, pontive-spec 51 §9)", () => {
  it("sends bc-authorize with one pontive_action, then polls through authorization_pending to the token", async () => {
    idp.polls = [pending, pending, issued];
    const onRequested = vi.fn();
    const token = await run({ ...base(), onRequested });

    expect(token).toEqual({
      access_token: "at",
      token_type: "Bearer",
      expires_in: 900,
      authorization_details: [{ type: "pontive_action", approval_request_id: "apr_1" }],
      approvalRequestId: "apr_1",
    });
    expect(onRequested).toHaveBeenCalledWith({ id: "apr_1", expiresIn: 600, interval: 5 });

    const [start, ...polls] = idp.sent;
    expect(start!.url).toBe(`${ISSUER}/oauth2/bc-authorize`);
    expect(start!.auth).toBe(`Basic ${btoa("agt_1:s3cret")}`);
    expect(Object.fromEntries(start!.form)).toEqual({
      client_id: "agt_1",
      login_hint: "user_1",
      organization_id: "org_1",
      binding_message: "Pay INV-0042",
      requested_expiry: "300",
      resource: "https://api.acme.com",
      scope: "invoices:write",
      authorization_details: expect.any(String),
    });
    expect(JSON.parse(start!.form.get("authorization_details")!)).toEqual([
      {
        type: "pontive_action",
        action: { type: "permission", resource_type: "invoice", permission: "invoice_pay" },
        resource: { type: "invoice", id: "res_inv42" },
        summary: "Pay invoice INV-0042, $2,500.00 to Globex",
        // pontive-spec 51 §6.2's third vector.
        details_digest: "sha256:1051a3b271461a58566f44778b7e1ccdb4d859bafa5aae5966b1d27de8f8a414",
      },
    ]);
    expect(polls).toHaveLength(3);
    for (const p of polls) {
      expect(p.url).toBe(`${ISSUER}/oauth2/token`);
      expect(Object.fromEntries(p.form)).toEqual({ grant_type: "urn:openid:params:grant-type:ciba", auth_req_id: "apr_1", client_id: "agt_1" });
    }
  });

  it("waits the interval before each poll, and 5 s longer after each slow_down", async () => {
    idp.polls = [slowDown, pending, issued];
    const timer = vi.spyOn(globalThis, "setTimeout");
    await run(base());
    expect(timer.mock.calls.map((c) => c[1])).toEqual([5_000, 10_000, 10_000]);
    timer.mockRestore();
  });

  it("sends a scope action and a login_hint_token, and a client assertion instead of a secret", async () => {
    idp.polls = [issued];
    await run({
      issuer: ISSUER,
      clientId: "agt_1",
      clientAssertion: async () => "jwt.assertion",
      loginHintToken: "user-at",
      action: { type: "scope", scope: "files:write", tool: "write_file" },
      fetch: idp.fetch,
    });
    const start = idp.sent[0]!;
    expect(start.auth).toBeNull();
    expect(start.form.get("client_assertion")).toBe("jwt.assertion");
    expect(start.form.get("client_assertion_type")).toBe("urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    expect(start.form.get("login_hint_token")).toBe("user-at");
    expect(start.form.has("login_hint")).toBe(false);
    expect(JSON.parse(start.form.get("authorization_details")!)).toEqual([
      { type: "pontive_action", action: { type: "scope", scope: "files:write", tool: "write_file" } },
    ]);
  });

  it("sends a connection action, the release of a user's provider token, with no resource and no digest (pontive-spec 62 §8.3)", async () => {
    idp.polls = [issued];
    await run({
      issuer: ISSUER,
      clientId: "agt_1",
      clientSecret: "s3cret",
      loginHint: "user_1",
      action: { type: "connection", appId: "app_cal", connection: "google" },
      summary: "Read Ann's calendar to prepare tomorrow's meeting",
      tokenResource: "https://api.acme.com",
      fetch: idp.fetch,
    });
    const start = idp.sent[0]!;
    expect(start.form.get("resource")).toBe("https://api.acme.com");
    expect(JSON.parse(start.form.get("authorization_details")!)).toEqual([
      {
        type: "pontive_action",
        action: { type: "connection", app_id: "app_cal", connection: "google" },
        summary: "Read Ann's calendar to prepare tomorrow's meeting",
      },
    ]);
  });

  it("refuses a connection action with a resource, details or a digest, or without its app or connection, before sending anything", async () => {
    const connection = { type: "connection" as const, appId: "app_cal", connection: "google" };
    const { resource, details, ...rest } = base();
    const plain = { ...rest, action: connection };
    await expect(requestApproval({ ...plain, resource })).rejects.toThrow(TypeError);
    await expect(requestApproval({ ...plain, details })).rejects.toThrow(TypeError);
    await expect(requestApproval({ ...plain, detailsDigest: "sha256:00" })).rejects.toThrow(TypeError);
    await expect(requestApproval({ ...plain, action: { ...connection, appId: "" } })).rejects.toThrow(/appId and connection/);
    expect(idp.sent).toEqual([]);
  });

  it("falls back to /oauth2/bc-authorize when discovery names no backchannel endpoint", async () => {
    delete idp.discovery.backchannel_authentication_endpoint;
    idp.polls = [issued];
    await run(base());
    expect(idp.sent[0]!.url).toBe(`${ISSUER}/oauth2/bc-authorize`);
  });

  it("throws ApprovalDeniedError on access_denied and expired_token", async () => {
    idp.polls = [pending, () => Response.json({ error: "access_denied", error_description: "denied by ada" }, { status: 400 })];
    const denied = await run(base());
    expect(denied).toBeInstanceOf(ApprovalDeniedError);
    expect(denied).toMatchObject({ code: "approval_denied", requestId: "apr_1", message: "denied by ada" });

    resetOidcCaches();
    idp.polls = [() => Response.json({ error: "expired_token" }, { status: 400 })];
    expect(await run(base())).toMatchObject({ code: "approval_expired", requestId: "apr_1" });
  });

  it("throws CibaError for a refused request or another token error", async () => {
    idp.started = () => Response.json({ error: "access_denied", error_description: "no delegation" }, { status: 403 });
    const refused = await run(base());
    expect(refused).toBeInstanceOf(CibaError);
    expect(refused).toMatchObject({ status: 403, code: "access_denied" });
    expect(idp.sent).toHaveLength(1);

    idp.started = () => Response.json({ auth_req_id: "apr_1", expires_in: 600, interval: 5 });
    idp.polls = [() => Response.json({ error: "invalid_grant" }, { status: 400 })];
    expect(await run(base())).toMatchObject({ name: "CibaError", code: "invalid_grant" });
  });

  it("needs the user acted for", async () => {
    await expect(requestApproval({ ...base(), loginHint: undefined })).rejects.toThrow(/loginHint/);
  });

  it("stops waiting on abort and cancels the pending request", async () => {
    const controller = new AbortController();
    const outcome = requestApproval({ ...base(), signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort(new Error("user gave up"));
    const err = await outcome;
    expect(String(err)).toContain("user gave up");
    const cancel = idp.sent.find((s) => s.url === `${ISSUER}/oauth2/bc-authorize/cancel`);
    expect(cancel).toBeDefined();
    expect(cancel!.auth).toBe(`Basic ${btoa("agt_1:s3cret")}`);
    expect(cancel!.form.get("auth_req_id")).toBe("apr_1");
  });
});
