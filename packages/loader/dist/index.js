const F = __CORE_ELEMENTS_VERSION__, U = [
  "/__auth/auth/v1/runtime-config",
  "/auth/v1/runtime-config"
], x = 1500, V = /^\d+\.\d+\.\d+$/;
function K(t) {
  return typeof t == "string" && V.test(t);
}
function I(t) {
  return typeof t == "string" && /^https?:\/\//.test(t);
}
function M(t) {
  return typeof t == "string" && /^sha(256|384|512)-[A-Za-z0-9+/]+=*$/.test(t);
}
async function D(t = {}) {
  const a = t.fetchImpl ?? globalThis.fetch;
  if (typeof a != "function") return null;
  const l = t.urls ?? G(), f = t.timeoutMs ?? x;
  for (const e of l) {
    const p = await H(a, e, f);
    if (p) return p;
  }
  return null;
}
function G() {
  return typeof window < "u" && typeof window.__pontRuntimeConfigUrl == "string" ? [window.__pontRuntimeConfigUrl] : U;
}
async function H(t, a, l) {
  const f = typeof AbortController == "function" ? new AbortController() : null, e = f ? setTimeout(() => f.abort(), l) : null;
  try {
    const p = await t(a, {
      headers: { accept: "application/json" },
      signal: f?.signal
    });
    if (!p.ok) return null;
    const n = await p.json();
    if (!n || !K(n.core_elements_version)) return null;
    const g = {
      core_elements_version: n.core_elements_version,
      source: typeof n.source == "string" ? n.source : void 0,
      catalog_revision: typeof n.catalog_revision == "number" ? n.catalog_revision : void 0
    };
    return n.assets && I(n.assets.js) && I(n.assets.css) && (g.assets = { js: n.assets.js, css: n.assets.css }), n.integrity && M(n.integrity.js) && M(n.integrity.css) && (g.integrity = { js: n.integrity.js, css: n.integrity.css }), g;
  } catch {
    return null;
  } finally {
    e && clearTimeout(e);
  }
}
let N = null, k = null;
const S = "@pontive/pontkit-core", W = [
  (t) => `https://cdn.jsdelivr.net/npm/${S}@${t}/dist/index.mjs`,
  (t) => `https://unpkg.com/${S}@${t}/dist/index.mjs`,
  (t) => `https://esm.sh/${S}@${t}/dist/index.mjs`
], q = [
  (t) => `https://cdn.jsdelivr.net/npm/${S}@${t}/dist/styles.css`,
  (t) => `https://unpkg.com/${S}@${t}/dist/styles.css`,
  (t) => `https://esm.sh/${S}@${t}/dist/styles.css`
], z = F;
function B(t, a) {
  return new Promise((l, f) => {
    const e = document.createElement("link");
    e.rel = "stylesheet", e.href = t, a && (e.integrity = a, e.crossOrigin = "anonymous"), e.onload = () => l(), e.onerror = (p) => f(p), document.head.appendChild(e);
  });
}
function X(t, a) {
  return new Promise((l, f) => {
    const e = document.createElement("script");
    e.type = "module", e.src = t, e.integrity = a, e.crossOrigin = "anonymous", e.onload = () => l(), e.onerror = () => f(new Error(`core-elements module at ${t} failed to load or did not match its integrity hash`)), document.head.appendChild(e);
  }).then(
    () => import(
      /* webpackIgnore: true */
      /* turbopackIgnore: true */
      /* @vite-ignore */
      t
    )
  );
}
async function Z() {
  return typeof window > "u" || typeof document > "u" ? null : window.__pontLoaded ? window.__pontCoreSdk : window.__pontLoading ? window.__pontLoading : (k || (k = J().catch((t) => {
    throw k = null, window.__pontLoading = void 0, t;
  }), window.__pontLoading = k), k);
}
async function J() {
  const t = await D(), a = t?.core_elements_version ?? z, l = W.map((n) => n(a)), f = q.map((n) => n(a));
  t?.assets && (l.unshift(t.assets.js), f.unshift(t.assets.css));
  const e = t?.integrity;
  let p = null;
  for (let n = 0; n < l.length; n++) {
    const g = l[n], O = f[n];
    try {
      let P = function(i) {
        if (!i) return i;
        const C = [];
        let _ = !1, m = null;
        const h = new Promise((o) => {
          m = o;
        }), y = new Proxy(i, {
          get(o, c, d) {
            if (c === "configure")
              return (...u) => {
                const r = o.configure?.(...u);
                _ = !0;
                try {
                  C.forEach(({ prop: w, args: $, resolve: A, reject: E }) => {
                    try {
                      const v = o[w].apply(o, $);
                      v && typeof v.then == "function" ? v.then(A).catch(E) : A(v);
                    } catch (b) {
                      E(b);
                    }
                  });
                } catch {
                }
                C.length = 0;
                try {
                  y.__configured = !0;
                } catch {
                }
                return m?.(), r;
              };
            const s = o[c];
            return typeof s == "function" ? (...u) => {
              if (!_)
                return new Promise((r, w) => {
                  C.push({ prop: c, args: u, resolve: r, reject: w });
                });
              try {
                return s.apply(o, u);
              } catch (r) {
                throw r;
              }
            } : s;
          }
        });
        try {
          y.__whenConfigured = h, y.__configured = _;
        } catch {
        }
        try {
          i.__whenConfigured = h, i.__configured = _;
          const o = i.configure;
          typeof o == "function" && (i.configure = (...d) => {
            const s = o.apply(i, d);
            _ = !0;
            try {
              C.forEach(({ prop: u, args: r, resolve: w, reject: $ }) => {
                try {
                  const E = i[u].apply(i, r);
                  E && typeof E.then == "function" ? E.then(w).catch($) : w(E);
                } catch (A) {
                  $(A);
                }
              });
            } catch {
            }
            C.length = 0;
            try {
              i.__configured = !0;
            } catch {
            }
            return m?.(), s;
          });
          const c = i.startLoginflow;
          typeof c == "function" && (i.startLoginflow = (...d) => _ ? c.apply(i, d) : new Promise((s, u) => {
            h.then(() => {
              try {
                const r = c.apply(i, d);
                r && typeof r.then == "function" ? r.then(s).catch(u) : s(r);
              } catch (r) {
                u(r);
              }
            }).catch(() => {
              try {
                const r = c.apply(i, d);
                r && typeof r.then == "function" ? r.then(s).catch(u) : s(r);
              } catch (r) {
                u(r);
              }
            });
          }));
        } catch {
        }
        try {
          h.then(() => {
            setTimeout(() => {
              try {
                document.querySelectorAll("pont-signin, pont-signup").forEach((o) => {
                  try {
                    if (o.__pontInitRetried) return;
                    o.__pontInitRetried = !0;
                    const c = o.__pontRetryInit;
                    if (typeof c == "function") {
                      try {
                        c.call(o);
                      } catch (d) {
                        console.error(d);
                      }
                      return;
                    }
                    if (o.__pontFailedForConfig)
                      try {
                        o.connectedCallback?.();
                      } catch (d) {
                        console.error(d);
                      }
                  } catch {
                  }
                });
              } catch {
              }
            }, 0);
          });
        } catch {
        }
        return y;
      };
      await B(O, e?.css);
      const L = e ? await X(g, e.js) : await import(
        /* webpackIgnore: true */
        /* turbopackIgnore: true */
        /* @vite-ignore */
        g
      ), j = L.useAuthProvider?.(), R = P(j);
      try {
        L.Auth = R, L.useAuthProvider = () => R;
      } catch {
      }
      window.__pontCoreSdk = {
        ...L,
        Auth: R
      }, N = window.__pontCoreSdk, window.__pontLoaded = !0, window.__pontLoading = void 0;
      try {
        const i = (C) => {
          const _ = customElements.get(C);
          if (!_) return;
          const m = _.prototype;
          if (m.__pontConfiguredPatched) return;
          m.__pontConfiguredPatched = !0;
          const h = m.connectedCallback;
          typeof h == "function" && (m.connectedCallback = function(...y) {
            const o = window.__pontCoreSdk?.Auth, c = o?.__whenConfigured, d = !!o?.__configured;
            if (c && !d) {
              c.then(() => {
                try {
                  h.apply(this, y);
                } catch (s) {
                  console.error(s);
                }
              }).catch(() => {
                try {
                  h.apply(this, y);
                } catch (s) {
                  console.error(s);
                }
              });
              return;
            }
            try {
              h.apply(this, y);
            } catch (s) {
              if (s && typeof s.message == "string" && s.message.includes("Auth.configure() must be called") && c) {
                c.then(() => {
                  try {
                    h.apply(this, y);
                  } catch (u) {
                    console.error(u);
                  }
                });
                return;
              }
              throw s;
            }
          });
        };
        ["pont-signin", "pont-signup"].forEach(i);
      } catch {
      }
      return console.log(
        `PontKit Web Components loaded (${a}) from:`,
        g
      ), N;
    } catch (P) {
      console.error(`Failed loading from ${g}`, P), p = P;
    }
  }
  throw console.error(
    "❌ Failed to load PontKit web components from all CDNs.",
    p
  ), p;
}
let T = null;
async function Q() {
  typeof window > "u" || window.__pontCoreSdk?.openAccountSettingsModal || (T || (T = Z().then(() => {
    window.__pontCoreSdk?.openAccountSettingsModal || console.warn(
      "[pontive-react] Core sdk loaded but modal functions are missing."
    );
  }).catch((t) => {
    throw console.error("[pontive-react] Failed to load core SDK:", t), t;
  })), await T);
}
export {
  F as CORE_ELEMENTS_VERSION,
  U as RUNTIME_CONFIG_PATHS,
  x as RUNTIME_CONFIG_TIMEOUT_MS,
  Q as ensureCoreSdkLoaded,
  D as fetchRuntimeConfig,
  K as isExactVersion,
  M as isSriHash,
  Z as loadWebComponents
};
//# sourceMappingURL=index.js.map
