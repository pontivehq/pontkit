import { forwardRef as C, useRef as y, useState as M, useEffect as m, useLayoutEffect as U, createElement as h, createContext as D, useContext as W, useMemo as _ } from "react";
import { loadWebComponents as j, ensureCoreSdkLoaded as v } from "@pontive/pontkit-loader";
import { createPortal as x } from "react-dom";
const H = /* @__PURE__ */ new Set(["className", "style", "id", "slot"]), k = typeof window < "u" ? U : m;
function i(t) {
  const e = t === "pont-provider";
  return C((n, o) => {
    const r = y(null), l = y({}), [a, u] = M(null), { fallback: s, children: d, ...I } = n, P = {}, E = {};
    for (const [c, f] of Object.entries(I))
      (H.has(c) ? P : E)[c] = f;
    m(() => {
      e && j().catch(console.error);
    }, []), k(() => {
      const c = r.current;
      if (!c) return;
      let f = !1;
      function b() {
        if (!(f || !c)) {
          for (const [A, g] of Object.entries(E))
            if (l.current[A] !== g)
              try {
                c[A] = g, l.current[A] = g;
              } catch {
              }
        }
      }
      return customElements.get(t) ? b() : customElements.whenDefined(t).then(b), () => {
        f = !0;
      };
    }), k(() => {
      const c = r.current;
      if (!c || s == null) return;
      const f = document.createElement("div");
      return f.setAttribute("part", "fallback"), c.prepend(f), u(f), () => {
        f.remove(), u(null);
      };
    }, [s == null]);
    function O(c) {
      r.current = c, typeof o == "function" ? o(c) : o && (o.current = c);
    }
    return h(
      t,
      { ...P, ref: O },
      d ?? null,
      a ? x(s, a) : null
    );
  });
}
const K = { isAuthenticated: !1, resolved: !1 }, L = D(
  void 0
);
function w(t) {
  const e = W(L);
  if (e === void 0)
    throw new Error(
      `${t} was called outside <Provider>. Wrap your app in the Provider from @pontive/pontkit-react/react — the same component that configures \`env\`.`
    );
  return e;
}
function S() {
  return w("useAuthState").auth;
}
function G() {
  return w("useEnvConfig").env;
}
function V(t, e) {
  const [n, o] = M(K);
  return m(() => {
    if (!t) return;
    let r = !1;
    function l(s) {
      r || !s || o(
        (d) => d.isAuthenticated === s.isAuthenticated && d.resolved === s.resolved ? d : { isAuthenticated: !!s.isAuthenticated, resolved: !!s.resolved }
      );
    }
    function a(s) {
      l(s.detail);
    }
    t.addEventListener("pont:auth-changed", a);
    function u() {
      l(t?.auth);
    }
    return u(), customElements.whenDefined(e).then(u), () => {
      r = !0, t.removeEventListener("pont:auth-changed", a);
    };
  }, [t, e]), n;
}
function F({
  value: t,
  children: e
}) {
  return h(L.Provider, { value: t }, e);
}
function J({
  children: t,
  fallback: e = null
}) {
  const { isAuthenticated: n, resolved: o } = S();
  return o ? n ? t : null : e;
}
function Q({
  children: t,
  fallback: e = null
}) {
  const { isAuthenticated: n, resolved: o } = S();
  return o ? n ? null : t : e;
}
function R({
  children: t,
  fallback: e = null
}) {
  const { resolved: n } = S();
  return n ? t : e;
}
function T({
  children: t,
  loading: e = null,
  redirectUrl: n,
  onRedirect: o
}) {
  const { auth: r, env: l } = w("Authenticated"), a = y(!1), u = n || l?.signinUrl;
  return m(() => {
    if (!(!r.resolved || r.isAuthenticated) && !a.current) {
      if (!u) {
        console.error(
          "[pontive] <Authenticated> has nobody to redirect to: pass `redirectUrl`, or give the Provider an `env.signinUrl`."
        );
        return;
      }
      a.current = !0, o ? o(u) : window.location.href = u;
    }
  }, [r.resolved, r.isAuthenticated, u, o]), r.resolved ? r.isAuthenticated ? t : null : e;
}
function p() {
  return typeof window > "u" ? void 0 : window.__pontCoreSdk;
}
async function X() {
  await v(), p()?.openAccountSettingsModal?.();
}
async function Y() {
  await v(), p()?.closeAccountSettingsModal?.();
}
async function Z() {
  await v(), p()?.openMemberManagementModal?.();
}
async function N() {
  await v(), p()?.closeMemberManagementModal?.();
}
async function tt(t) {
  await v(), p()?.setLocales?.(t);
}
function et() {
  const t = p();
  return typeof window > "u" ? null : t?.Auth ? t.Auth : (console.warn(
    "Auth is not loaded yet! Make sure loadWebComponents() has completed."
  ), null);
}
const $ = i("pont-provider"), nt = C(
  ({ children: t, ...e }, n) => {
    const [o, r] = M(null), l = V(o, "pont-provider"), a = e.env ?? null, u = _(() => ({ auth: l, env: a }), [l, a]);
    function s(d) {
      r(d), typeof n == "function" ? n(d) : n && (n.current = d);
    }
    return h(
      $,
      { ...e, ref: s },
      h(F, { value: u }, t)
    );
  }
), ot = i("pont-preview"), rt = i("pont-layout"), st = i("pont-signin"), ct = i("pont-signup"), ut = i("pont-account-settings"), it = i("pont-member-management"), at = i("pont-nav-user"), lt = i("pont-account-info"), dt = i("pont-location-info"), ft = i("pont-urls-info"), pt = i("pont-personal-info");
export {
  lt as AccountInfo,
  ut as AccountSettings,
  R as AuthResolved,
  T as Authenticated,
  rt as Layout,
  dt as LocationInfo,
  it as MemberManagement,
  at as NavUser,
  pt as PersonalInfo,
  ot as Preview,
  nt as Provider,
  J as SignedIn,
  Q as SignedOut,
  st as Signin,
  ct as Signup,
  ft as UrlsInfo,
  Y as closeAccountSettingsModalAsync,
  N as closeMemberManagementModalAsync,
  Z as opeMemberManagementModalAsync,
  X as openAccountSettingsModalAsync,
  tt as setLocales,
  et as useAuthProvider,
  S as useAuthState,
  G as useEnvConfig
};
//# sourceMappingURL=index.js.map
