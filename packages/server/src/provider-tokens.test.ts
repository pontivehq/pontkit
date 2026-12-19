import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApprovalDeniedError, ApprovalError } from "./approval";
import { resetOidcCaches } from "./oidc";
import {
  InteractionRequiredError,
  interactionToolError,
  PROVIDER_ACCESS_TOKEN_TYPE,
  ProviderTokenError,
  providerTokens,
  type ProviderTokenRequest,
} from "./provider-tokens";

/** pontive-spec 62 §6 and §13, shared byte for byte with pontive-go and pontive-python: its "about" is the contract. */
interface WireRequest {
  subject_token?: string;
  delegation_id?: string;
  app_id?: string;
  connection?: string;
  scopes?: string[];
  purpose?: string;
  agent_instance?: string;
}
interface Answer {
  status: number;
  body: unknown;
}
interface Thrown {
  type: "interaction_required" | "approval_denied" | "approval_refused" | "oauth";
  status: number;
  error: string;
  reason?: string;
  interaction_uri?: string | null;
  missing_scopes?: string[];
  approval_request_id?: string | null;
  approval_reason?: string;
  tool_error?: string;
  elicitation_message?: string;
}
interface Vectors {
  issuer: string;
  token_endpoint: string;
  clients: Record<string, { client_id: string; client_secret: string }>;
  vectors: {
    name: string;
    client: string;
    request: WireRequest;
    form: Record<string, string>;
    answer: Answer;
    returns?: { access_token: string; expires_in: number | null; scopes: string[]; connected_account_id: string };
    throws?: Thrown;
  }[];
  refused: { name: string; request: WireRequest }[];
  cache: {
    name: string;
    steps: { at: number; request: WireRequest; asks: boolean; answer?: Answer; returns?: string; throws?: string }[];
  }[];
}

const V = JSON.parse(readFileSync(new URL("./testdata/provider-token-vectors.json", import.meta.url), "utf8")) as Vectors;

const request = (w: WireRequest): ProviderTokenRequest => ({
  ...(w.subject_token !== undefined ? { subjectToken: w.subject_token } : {}),
  ...(w.delegation_id !== undefined ? { delegationId: w.delegation_id } : {}),
  appId: w.app_id!,
  connection: w.connection!,
  ...(w.scopes !== undefined ? { scopes: w.scopes } : {}),
  ...(w.purpose !== undefined ? { purpose: w.purpose } : {}),
  ...(w.agent_instance !== undefined ? { agentInstance: w.agent_instance } : {}),
});

type Sent = { url: string; auth: string | null; form: URLSearchParams };

/** Discovery and the token endpoint, which answers `answers` in turn. */
class FakeIssuer {
  sent: Sent[] = [];
  answers: Answer[] = [];
  fetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${V.issuer}/.well-known/openid-configuration`) {
      return Response.json({ issuer: V.issuer, token_endpoint: V.token_endpoint, jwks_uri: `${V.issuer}/oauth2/jwks` });
    }
    this.sent.push({ url, auth: new Headers(init?.headers).get("authorization"), form: new URLSearchParams(init?.body as URLSearchParams) });
    const answer = this.answers.shift();
    if (!answer) throw new Error(`unexpected request to ${url}`);
    return typeof answer.body === "string"
      ? new Response(answer.body, { status: answer.status, headers: { "content-type": "text/html" } })
      : Response.json(answer.body, { status: answer.status });
  };
}

/** HTTP Basic decoded: base64, then each part form-urldecoded (RFC 6749 §2.3.1). */
function basic(header: string | null): [string, string] {
  const [id, secret] = atob(header!.replace(/^Basic /, "")).split(":") as [string, string];
  const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, " "));
  return [decode(id), decode(secret)];
}

const NOW = Date.UTC(2026, 11, 20, 9, 0, 0);

let idp: FakeIssuer;
beforeEach(() => {
  resetOidcCaches();
  idp = new FakeIssuer();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const client = (name = "agent") =>
  providerTokens({ issuer: V.issuer, clientId: V.clients[name]!.client_id, clientSecret: V.clients[name]!.client_secret, fetch: idp.fetch });

describe("providerTokens (pontive-spec 62 §6, the shared vectors)", () => {
  it.each(V.vectors.map((v) => [v.name, v] as const))("%s", async (_, v) => {
    idp.answers = [v.answer];
    const outcome = await client(v.client)
      .get(request(v.request))
      .then(
        (token) => ({ token }),
        (err: unknown) => ({ err }),
      );

    expect(idp.sent).toHaveLength(1);
    const [sent] = idp.sent;
    expect(sent!.url).toBe(V.token_endpoint);
    expect(Object.fromEntries(sent!.form)).toEqual(v.form);
    expect(basic(sent!.auth)).toEqual([V.clients[v.client]!.client_id, V.clients[v.client]!.client_secret]);

    if (v.returns) {
      expect("token" in outcome && outcome.token).toEqual({
        accessToken: v.returns.access_token,
        ...(v.returns.expires_in !== null ? { expiresAt: NOW + v.returns.expires_in * 1000 } : {}),
        scopes: v.returns.scopes,
        connectedAccountId: v.returns.connected_account_id,
      });
      return;
    }
    const t = v.throws!;
    expect("err" in outcome).toBe(true);
    const err = (outcome as { err: unknown }).err;
    switch (t.type) {
      case "interaction_required": {
        expect(err).toBeInstanceOf(InteractionRequiredError);
        const e = err as InteractionRequiredError;
        expect({
          status: e.status,
          reason: e.reason,
          interaction_uri: e.interactionUri ?? null,
          missing_scopes: e.missingScopes,
          approval_request_id: e.approvalRequestId ?? null,
        }).toEqual({
          status: t.status,
          reason: t.reason,
          interaction_uri: t.interaction_uri,
          missing_scopes: t.missing_scopes,
          approval_request_id: t.approval_request_id,
        });
        expect(e.appId).toBe(v.request.app_id);
        expect(e.connection).toBe(v.request.connection);
        expect(interactionToolError(e)).toEqual({ content: [{ type: "text", text: t.tool_error }], isError: true });
        if (t.elicitation_message !== undefined) expect(e.elicitationMessage()).toBe(t.elicitation_message);
        // The token endpoint's own words never reach a model.
        const description = (v.answer.body as { error_description?: string }).error_description;
        if (description) expect(t.tool_error).not.toContain(description);
        break;
      }
      case "approval_denied": {
        expect(err).toBeInstanceOf(ApprovalDeniedError);
        const e = err as ApprovalDeniedError;
        expect(e.code).toBe(t.approval_reason);
        expect(e.requestId ?? null).toBe(t.approval_request_id);
        break;
      }
      case "approval_refused": {
        expect(err).toBeInstanceOf(ApprovalError);
        expect(err).not.toBeInstanceOf(ApprovalDeniedError);
        const e = err as ApprovalError;
        expect(e.code).toBe(t.approval_reason);
        expect(e.requestId ?? null).toBe(t.approval_request_id);
        break;
      }
      case "oauth": {
        expect(err).toBeInstanceOf(ProviderTokenError);
        const e = err as ProviderTokenError;
        expect({ status: e.status, code: e.code }).toEqual({ status: t.status, code: t.error });
        break;
      }
    }
    // No error carries a token: neither the subject sent nor any released.
    const text = `${(err as Error).message}\n${(err as Error).stack ?? ""}`;
    if (v.request.subject_token) expect(text).not.toContain(v.request.subject_token);
  });

  it.each(V.refused.map((r) => [r.name, r] as const))("refuses %s before sending anything", async (_, r) => {
    await expect(client().get(request(r.request))).rejects.toThrow(TypeError);
    expect(idp.sent).toEqual([]);
  });

  it("sends a client assertion instead of a secret, a fresh one per request", async () => {
    let n = 0;
    const tokens = providerTokens({ issuer: V.issuer, clientId: "agt_calendar", clientAssertion: () => `assertion-${++n}`, fetch: idp.fetch });
    const v = V.vectors[0]!;
    idp.answers = [v.answer];
    await tokens.get(request({ ...v.request, subject_token: "opaque-so-never-kept" }));
    idp.answers = [v.answer];
    await tokens.get(request({ ...v.request, subject_token: "opaque-so-never-kept" }));
    expect(idp.sent.map((s) => s.auth)).toEqual([null, null]);
    expect(idp.sent.map((s) => [s.form.get("client_assertion_type"), s.form.get("client_assertion"), s.form.get("client_id")])).toEqual([
      ["urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "assertion-1", "agt_calendar"],
      ["urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "assertion-2", "agt_calendar"],
    ]);
  });

  it("needs an issuer, a client id and one of a secret and an assertion", () => {
    expect(() => providerTokens({ issuer: "", clientId: "agt_1", clientSecret: "s" })).toThrow(TypeError);
    expect(() => providerTokens({ issuer: V.issuer, clientId: "", clientSecret: "s" })).toThrow(TypeError);
    expect(() => providerTokens({ issuer: V.issuer, clientId: "agt_1" })).toThrow(TypeError);
    expect(() => providerTokens({ issuer: V.issuer, clientId: "agt_1", clientSecret: "s", clientAssertion: "a" })).toThrow(TypeError);
  });

  it("names its token type", () => {
    expect(PROVIDER_ACCESS_TOKEN_TYPE).toBe("urn:pontive:params:oauth:token-type:provider-access-token");
  });
});

describe("providerTokens' cache (pontive-spec 62 §13, the shared vectors)", () => {
  it.each(V.cache.map((c) => [c.name, c] as const))("%s", async (_, c) => {
    const tokens = client();
    for (const [i, step] of c.steps.entries()) {
      vi.setSystemTime(NOW + step.at * 1000);
      const before = idp.sent.length;
      if (step.answer) idp.answers = [step.answer];
      const outcome = await tokens.get(request(step.request)).then(
        (t) => t.accessToken,
        (err: unknown) => err,
      );
      expect(idp.sent.length - before, `step ${i} asks`).toBe(step.asks ? 1 : 0);
      if (step.returns !== undefined) expect(outcome, `step ${i}`).toBe(step.returns);
      if (step.throws === "interaction_required") expect(outcome, `step ${i}`).toBeInstanceOf(InteractionRequiredError);
    }
  });

  const A = V.cache[0]!.steps[0]!;

  it("makes one request for concurrent gets of one key", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = idp.fetch;
    const slow: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as URL | Request).toString();
      if (url === V.token_endpoint) await gate;
      return fetchImpl(input, init);
    };
    const shared = providerTokens({ issuer: V.issuer, clientId: "agt_calendar", clientSecret: "agent-secret", fetch: slow });
    idp.answers = [A.answer!];
    const gets = Array.from({ length: 5 }, () => shared.get(request(A.request)));
    release();
    const got = await Promise.all(gets);
    expect(new Set(got.map((t) => t.accessToken))).toEqual(new Set([A.returns]));
    expect(idp.sent).toHaveLength(1);
  });

  it("lets one caller's signal end its own wait, not the shared request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = idp.fetch;
    const slow: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : (input as URL | Request).toString();
      if (url === V.token_endpoint) await gate;
      return fetchImpl(input, init);
    };
    const shared = providerTokens({ issuer: V.issuer, clientId: "agt_calendar", clientSecret: "agent-secret", fetch: slow });
    idp.answers = [A.answer!];
    const abort = new AbortController();
    const first = shared.get({ ...request(A.request), signal: abort.signal });
    const second = shared.get(request(A.request));
    abort.abort(new Error("gave up"));
    await expect(first).rejects.toThrow("gave up");
    release();
    expect((await second).accessToken).toBe(A.returns);
    expect(idp.sent).toHaveLength(1);
  });

  it("keeps at most 1000 releases, dropping the oldest", async () => {
    const tokens = client();
    const subject = (i: number) => `x.${btoa(JSON.stringify({ sub: `user_${i}` })).replace(/=+$/, "")}.y`;
    for (let i = 0; i < 1001; i++) {
      idp.answers = [A.answer!];
      await tokens.get(request({ ...A.request, subject_token: subject(i) }));
    }
    expect(idp.sent).toHaveLength(1001);
    await tokens.get(request({ ...A.request, subject_token: subject(1000) }));
    expect(idp.sent).toHaveLength(1001);
    idp.answers = [A.answer!];
    await tokens.get(request({ ...A.request, subject_token: subject(0) }));
    expect(idp.sent).toHaveLength(1002);
  });
});
