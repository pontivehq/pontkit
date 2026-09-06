const w = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
];
function g(e) {
  const t = new Headers(e.headers);
  for (const a of w)
    t.delete(a);
  t.delete("host"), t.delete("content-length"), t.delete("accept-encoding");
  const r = new URL(e.url);
  return t.has("x-forwarded-proto") || t.set("x-forwarded-proto", r.protocol.replace(":", "")), t.has("x-forwarded-host") || t.set("x-forwarded-host", r.host), t.set("x-forwarded-for", $(e)), t;
}
function $(e) {
  const t = e.headers.get("x-forwarded-for"), r = e.headers.get("x-real-ip");
  return t || (r ?? "");
}
function y(e) {
  const t = new Headers();
  e.headers.forEach((r, a) => {
    a.toLowerCase() !== "set-cookie" && t.set(a, r);
  });
  for (const r of w)
    t.delete(r);
  t.delete("content-encoding"), t.delete("content-length");
  for (const r of x(e.headers))
    t.append("set-cookie", r);
  return t;
}
function x(e) {
  if (typeof e.getSetCookie == "function")
    return e.getSetCookie();
  const t = e.get("set-cookie");
  return t ? [t] : [];
}
const u = ["/auth/v1", "/oauth2"], d = "/__auth";
function f(e) {
  const t = (e ?? "").trim();
  if (!t)
    throw new TypeError("authHost is required");
  const r = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(
    t.replace(/^https?:\/\//i, "").split("/")[0]
  ), a = /^https?:\/\//i.test(t) ? "" : `${r ? "http" : "https"}://`;
  let n;
  try {
    n = new URL(`${a}${t}`);
  } catch {
    throw new TypeError(`authHost "${t}" is not a hostname or an origin`);
  }
  if (n.pathname !== "/" || n.search || n.hash)
    throw new TypeError(
      `authHost "${t}" must be a bare origin — the path comes from the request being proxied`
    );
  if (n.protocol !== "https:" && !r)
    throw new TypeError(`authHost "${t}" must be https outside loopback`);
  return n.origin;
}
function p(e) {
  const t = (e ?? "").trim().replace(/\/+$/, "");
  if (t === "")
    return "";
  if (!t.startsWith("/"))
    throw new TypeError(`basePath "${e}" must start with "/"`);
  return t;
}
function l(e, t) {
  return e === t || e.startsWith(`${t}/`);
}
function b(e) {
  const t = f(e.authHost), r = p(e.basePath ?? d), a = e.paths ?? u, n = e.fetch ?? globalThis.fetch;
  function c(o) {
    const h = new URL(o.url);
    if (!l(h.pathname, r))
      return null;
    const i = h.pathname.slice(r.length) || "/", s = new URL(`${i}${h.search}`, t);
    return s.origin !== t ? null : a.some((m) => l(s.pathname, m)) ? s : null;
  }
  return {
    basePath: r,
    origin: t,
    matcher: a.map((o) => `${r}${o}/:path*`),
    handles(o) {
      return c(o) !== null;
    },
    async forward(o) {
      const h = c(o);
      if (!h)
        return new Response("Not Found", { status: 404 });
      const i = o.method === "GET" || o.method === "HEAD" ? void 0 : o.body;
      try {
        const s = await n(h, {
          method: o.method,
          headers: g(o),
          body: i,
          // Passed to the browser as-is. Followed here, a 302 from /authorize
          // would be resolved server-side and the browser would never see the
          // navigation it is supposed to make.
          redirect: "manual",
          ...i ? { duplex: "half" } : {}
        });
        return new Response(s.body, {
          status: s.status,
          statusText: s.statusText,
          headers: y(s)
        });
      } catch (s) {
        return console.warn(`Could not reach the auth server at ${t}:`, s), new Response("Bad Gateway", { status: 502 });
      }
    }
  };
}
function H(e) {
  const t = f(e.authHost), r = p(e.basePath ?? d), a = e.paths ?? u, n = {};
  for (const c of a)
    n[`${r}${c}`] = {
      target: t,
      // The single most important line, and the one a hand-written config
      // leaves out. Without it the auth server is asked to answer as
      // `localhost:5173` — a Host it has no project for — and the reply is a
      // CORS refusal and an empty issuer rather than anything that says so.
      changeOrigin: !0,
      // Only the base path comes off. The prefix below it is the path the auth
      // server actually serves.
      rewrite: (o) => r ? o.replace(r, "") : o
    };
  return n;
}
function P(e) {
  const t = f(e.authHost), r = p(e.basePath ?? d);
  return (e.paths ?? u).map((n) => ({
    source: `${r}${n}/:path*`,
    destination: `${t}${n}/:path*`
  }));
}
export {
  d as DEFAULT_BASE_PATH,
  u as DEFAULT_FORWARDED_PATHS,
  P as authProxyRewrites,
  b as createAuthProxy,
  H as viteAuthProxy
};
//# sourceMappingURL=server.js.map
