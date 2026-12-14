import { describe, it, expect, vi } from "vitest";
import { createAuthProxy } from "./proxy";
import { authProxyRewrites } from "./next";

// A proxy is judged by what it leaves alone.
//
// Every integration bug this suite pins down has the same shape: the proxy is
// working, requests arrive, responses come back, and one attribute of one header
// has been quietly altered on the way through — so the session simply does not
// persist, with no error anywhere to say why. The cookies and the Host are the
// two that matter, and neither of them fails loudly.

const AUTH_HOST = "tenant.idp.us.pontive-dev.com";
const APP = "https://app.acme.com";

/** Captures what the proxy sent upstream, and answers with what it is told. */
function upstream(response: Response = new Response("{}", { status: 200 })) {
  const sent: { url: URL; init: RequestInit }[] = [];

  const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
    sent.push({ url: new URL(String(url)), init: init ?? {} });
    return response;
  }) as unknown as typeof globalThis.fetch;

  return { fetch, sent };
}

function proxyTo(fetch: typeof globalThis.fetch, basePath?: string) {
  return createAuthProxy({ authHost: AUTH_HOST, fetch, basePath });
}

function headersOf(init: RequestInit): Headers {
  return init.headers as Headers;
}

describe("which requests are carried", () => {
  it("carries the endpoints the SDK calls", () => {
    const proxy = proxyTo(upstream().fetch);

    for (const path of [
      "/__pontive/v1/frontend/authflows/signin/start",
      "/__pontive/v1/frontend/webauthn/login/options",
      "/__pontive/v1/frontend/theme",
      "/__pontive/v1/me/sessions",
      "/__pontive/oauth2/token",
      "/__pontive/oauth2/userinfo",
      "/__pontive/oauth2/logout",
    ]) {
      expect(proxy.handles(new Request(`${APP}${path}`)), path).toBe(true);
    }
  });

  it("carries only the prefixes it is given", async () => {
    const { fetch, sent } = upstream();
    const proxy = createAuthProxy({ authHost: AUTH_HOST, fetch, paths: ["/v1/frontend"] });

    expect(proxy.handles(new Request(`${APP}/__pontive/v1/frontend/authflows/signin/start`))).toBe(true);
    for (const path of ["/__pontive/v1/me/sessions", "/__pontive/oauth2/token", "/__pontive/oauth2/session/token"]) {
      expect(proxy.handles(new Request(`${APP}${path}`)), path).toBe(false);
    }
    expect(proxy.matcher).toEqual(["/__pontive/v1/frontend/:path*"]);

    const refused = await proxy.forward(new Request(`${APP}/__pontive/oauth2/token`, { method: "POST", body: "grant_type=refresh_token" }));
    expect(refused.status).toBe(404);
    expect(sent).toHaveLength(0);

    expect(authProxyRewrites({ authHost: AUTH_HOST, paths: ["/v1/frontend"] })).toEqual([
      { source: "/__pontive/v1/frontend/:path*", destination: `https://${AUTH_HOST}/v1/frontend/:path*` },
    ]);
  });

  it("leaves the app's own routes alone", () => {
    const proxy = proxyTo(upstream().fetch);

    for (const path of ["/", "/signin", "/api/orders", "/__pontivez/anything"]) {
      expect(proxy.handles(new Request(`${APP}${path}`)), path).toBe(false);
    }
  });

  // The base path is given away wholesale to the proxy, so a path that climbs
  // out of it has to be judged by where it lands, not by how it is spelled.
  it("resolves a path before deciding, so traversal cannot reach past the allowed prefixes", async () => {
    const { fetch, sent } = upstream();
    const proxy = proxyTo(fetch);

    const climbing = new Request(`${APP}/__pontive/oauth2/../admin/keys`);

    expect(proxy.handles(climbing)).toBe(false);
    expect((await proxy.forward(climbing)).status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("mounts at the origin root when asked, which is the dev-server shape", () => {
    const proxy = proxyTo(upstream().fetch, "/");

    expect(proxy.handles(new Request(`${APP}/oauth2/token`))).toBe(true);
    expect(proxy.handles(new Request(`${APP}/orders`))).toBe(false);
  });
});

describe("what reaches the auth server", () => {
  it("strips the base path and keeps the query", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/logout?client_id=app_1`));

    expect(sent[0].url.href).toBe(
      `https://${AUTH_HOST}/oauth2/logout?client_id=app_1`,
    );
  });

  // The authorization server resolves which project it is answering as from
  // Host. The app's own hostname arrives there as "no such project", and the
  // symptom is a CORS refusal and an empty issuer rather than anything that
  // names the cause.
  it("does not carry the app's Host upstream", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/token`, {
        method: "POST",
        headers: { host: "app.acme.com" },
      }),
    );

    expect(headersOf(sent[0].init).get("host")).toBeNull();
    expect(sent[0].url.host).toBe(AUTH_HOST);
  });

  it("passes the browser's cookies through untouched", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/token`, {
        method: "POST",
        headers: { cookie: "__Host-sb_refresh=abc; sb_session_state=1" },
      }),
    );

    expect(headersOf(sent[0].init).get("cookie")).toBe(
      "__Host-sb_refresh=abc; sb_session_state=1",
    );
  });

  // Missing, auth-api assumes https and mints an https issuer — which is right
  // in production and wrong on a dev server, where every __Host- cookie is then
  // dropped for a scheme mismatch.
  it("tells the auth server which scheme the browser used", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(new Request("http://localhost:5173/__pontive/oauth2/token"));

    expect(headersOf(sent[0].init).get("x-forwarded-proto")).toBe("http");
  });

  // Overwriting it with the immediate peer forwards the address of whatever CDN
  // sits in front, so every user upstream looks like one client.
  it("passes an existing client-IP chain through rather than replacing it", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/token`, {
        headers: { "x-forwarded-for": "203.0.113.7, 198.51.100.1" },
      }),
    );

    expect(headersOf(sent[0].init).get("x-forwarded-for")).toBe(
      "203.0.113.7, 198.51.100.1",
    );
  });

  // Only the SDK's server-mode forwarder may vouch for an address, with the app's
  // credentials (pontive-spec 52 §14.4); a page must not name its own.
  it("never carries the browser's own vouching headers", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/token`, {
        headers: {
          "x-pontive-client-ip": "192.0.2.1",
          "x-pontive-client-user-agent": "forged",
          "x-pontive-forwarder-authorization": "Basic YXBwXzE6cw==",
        },
      }),
    );

    expect(headersOf(sent[0].init).get("x-pontive-client-ip")).toBeNull();
    expect(headersOf(sent[0].init).get("x-pontive-client-user-agent")).toBeNull();
    expect(headersOf(sent[0].init).get("x-pontive-forwarder-authorization")).toBeNull();
  });

  it("drops headers that describe the hop rather than the message", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/token`, {
        headers: { connection: "keep-alive", "keep-alive": "timeout=5" },
      }),
    );

    expect(headersOf(sent[0].init).get("connection")).toBeNull();
    expect(headersOf(sent[0].init).get("keep-alive")).toBeNull();
  });

  it("does not resolve redirects on the browser's behalf", async () => {
    const { fetch, sent } = upstream();

    await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/token`));

    expect(sent[0].init.redirect).toBe("manual");
  });
});

describe("what reaches the browser", () => {
  // The bug this exists for: `new Headers(response.headers)` folds repeated
  // headers into one comma-joined value, and a cookie carrying an Expires date
  // contains a comma — so two cookies come back as one unparseable string, and
  // the session survives until the first rotation.
  it("keeps every Set-Cookie a separate header", async () => {
    const answered = new Response("{}", { status: 200 });
    answered.headers.append(
      "set-cookie",
      "__Host-sb_refresh=abc; Path=/; Expires=Wed, 09 Jun 2027 10:18:14 GMT; HttpOnly; Secure; SameSite=Lax",
    );
    answered.headers.append(
      "set-cookie",
      "sb_session_state=1; Path=/; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Secure; SameSite=Lax",
    );

    const { fetch } = upstream(answered);
    const response = await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/token`));

    const cookies = response.headers.getSetCookie();

    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain("__Host-sb_refresh=abc");
    expect(cookies[1]).toContain("sb_session_state=1");
  });

  // Rewriting or scoping a cookie here would undo the only thing the proxy is
  // for: the server writes it with no Domain, which makes it host-only on THIS
  // origin, which is what first-party means.
  it("does not touch a cookie's attributes", async () => {
    const written = "__Host-sb_refresh=abc; Path=/; HttpOnly; Secure; SameSite=Lax";
    const answered = new Response(null, { status: 204 });
    answered.headers.append("set-cookie", written);

    const { fetch } = upstream(answered);
    const response = await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/token`));

    expect(response.headers.getSetCookie()).toEqual([written]);
  });

  it("passes a redirect back for the browser to follow", async () => {
    const { fetch } = upstream(
      new Response(null, { status: 302, headers: { location: `https://${AUTH_HOST}/signin` } }),
    );

    const response = await proxyTo(fetch).forward(
      new Request(`${APP}/__pontive/oauth2/logout`),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`https://${AUTH_HOST}/signin`);
  });

  it("does not claim an encoding for a body that has already been decoded", async () => {
    const { fetch } = upstream(
      new Response("{}", { status: 200, headers: { "content-encoding": "gzip", "content-length": "17" } }),
    );

    const response = await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/token`));

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-length")).toBeNull();
  });

  it("answers 502 when the auth server cannot be reached", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;

    vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await proxyTo(fetch).forward(new Request(`${APP}/__pontive/oauth2/token`));

    expect(response.status).toBe(502);
  });
});

describe("configuration", () => {
  it("refuses an authHost carrying a path, which would be prepended to every endpoint", () => {
    expect(() => createAuthProxy({ authHost: `${AUTH_HOST}/__pontive` })).toThrow(TypeError);
  });

  // The one hop the refresh token would travel in the clear, and invisible from
  // the browser, which sees its own https origin either way.
  it("refuses a plaintext upstream that is not loopback", () => {
    expect(() => createAuthProxy({ authHost: `http://${AUTH_HOST}` })).toThrow(TypeError);
    expect(() => createAuthProxy({ authHost: "localhost:9091" })).not.toThrow();
  });
});

describe("the next.js rewrites agree with the handler", () => {


  it("next rewrites map the base path onto the auth origin", () => {
    expect(authProxyRewrites({ authHost: AUTH_HOST })).toEqual([
      {
        source: "/__pontive/v1/frontend/:path*",
        destination: `https://${AUTH_HOST}/v1/frontend/:path*`,
      },
      {
        source: "/__pontive/v1/me/:path*",
        destination: `https://${AUTH_HOST}/v1/me/:path*`,
      },
      {
        source: "/__pontive/oauth2/:path*",
        destination: `https://${AUTH_HOST}/oauth2/:path*`,
      },
    ]);
  });
});
