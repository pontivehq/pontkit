import { CORE_ELEMENTS_VERSION } from "./core-elements-version";
import { fetchRuntimeConfig } from "./runtime-config";

let coreSdk: any = null;

// The load in flight, if any. This is the guard, and it is a promise rather
// than a boolean on purpose: a flag set before the first `await` let a second
// concurrent caller return `coreSdk` while it was still null, log that the
// SDK's modal functions were missing, and carry on as if it were ready. A
// promise gives every caller the same eventual answer. It is cleared on failure
// so a later call can retry rather than inherit a latched failure.
let loadPromise: Promise<any> | null = null;

const PACKAGE_NAME = "@pontive/pontkit-core";

// Base CDN templates (version will be injected)
const CDN_TEMPLATES = [
  (v: string) =>
    `https://cdn.jsdelivr.net/npm/${PACKAGE_NAME}@${v}/dist/index.mjs`,
  (v: string) => `https://unpkg.com/${PACKAGE_NAME}@${v}/dist/index.mjs`,
  (v: string) => `https://esm.sh/${PACKAGE_NAME}@${v}/dist/index.mjs`,
];

const CSS_TEMPLATES = [
  (v: string) =>
    `https://cdn.jsdelivr.net/npm/${PACKAGE_NAME}@${v}/dist/styles.css`,
  (v: string) => `https://unpkg.com/${PACKAGE_NAME}@${v}/dist/styles.css`,
  (v: string) => `https://esm.sh/${PACKAGE_NAME}@${v}/dist/styles.css`,
];

// Which release loads is decided by the PLATFORM, and failing that at BUILD
// time — never by asking a registry at runtime. This package used to fetch jsDelivr's version list and take the
// newest entry of any major — the `1.x` filter had been commented out — with
// `^1` as the fallback when the fetch failed, a different major from the 2.x
// the wrappers target. Whatever npm happened to hold newest is not a version
// anyone tested against, and a customer's page picked it up on the next reload
// with nothing in their build having changed.
//
// Now the project's auth server says which release its screens load
// (GET /auth/v1/runtime-config, see ./runtime-config.ts), so an embedded widget
// renders with the same bundle the hosted login pages do, and a canary or a
// promotion reaches it without a rebuild. CORE_ELEMENTS_VERSION — the exact
// release this package was built and tested with — is the fallback when that
// endpoint cannot be read.
const FALLBACK_VERSION = CORE_ELEMENTS_VERSION;

function loadCss(url: string, integrity?: string) {
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    if (integrity) {
      // SRI is only enforced on a CORS-mode fetch; the platform origin and the
      // public CDNs all answer with Access-Control-Allow-Origin: *.
      link.integrity = integrity;
      link.crossOrigin = "anonymous";
    }
    link.onload = () => resolve();
    link.onerror = (err) => reject(err);
    document.head.appendChild(link);
  });
}

// Loads the module through a <script type="module"> carrying the integrity
// attribute, then imports it. A dynamic import() cannot carry SRI, but the
// script element can, and once it has fetched and verified the module the
// browser's module map holds it under that URL — the import() that follows
// resolves from the map without a second fetch. A hash mismatch fails the
// script's load, the promise rejects, and the loader moves to the next
// source, which is the right outcome: bytes the platform did not gate must not
// run, wherever they came from.
function loadVerifiedModule(url: string, integrity: string): Promise<any> {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = url;
    script.integrity = integrity;
    script.crossOrigin = "anonymous";
    script.onload = () => resolve();
    script.onerror = () =>
      reject(new Error(`core-elements module at ${url} failed to load or did not match its integrity hash`));
    document.head.appendChild(script);
  }).then(
    () =>
      import(
        /* webpackIgnore: true */
        /* turbopackIgnore: true */
        /* @vite-ignore */
        url
      ),
  );
}

export async function loadWebComponents(): Promise<any> {
  // No DOM means no custom elements to define and no CDN to fetch from.
  //
  // Returning rather than throwing matters because src/index.ts calls this at
  // module scope: under a server renderer the rejection surfaced as a console
  // error on every render, reporting a failure that is not one. Checked before
  // the guards below so the browser still loads normally after hydration.
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }

  // Another copy of this package on the same page already finished loading.
  if (window.__pontLoaded) {
    return window.__pontCoreSdk;
  }

  // Another copy of this package on the same page is loading right now.
  if (window.__pontLoading) {
    return window.__pontLoading;
  }

  if (!loadPromise) {
    loadPromise = loadFromCdn().catch((err) => {
      loadPromise = null;
      window.__pontLoading = undefined;
      throw err;
    });

    window.__pontLoading = loadPromise;
  }

  return loadPromise;
}

async function loadFromCdn(): Promise<any> {
  const runtime = await fetchRuntimeConfig();
  const resolvedVersion = runtime?.core_elements_version ?? FALLBACK_VERSION;

  const CDN_SOURCES = CDN_TEMPLATES.map((fn) => fn(resolvedVersion));
  const CSS_SOURCES = CSS_TEMPLATES.map((fn) => fn(resolvedVersion));

  // The platform's own asset location goes first when it names one; the public
  // CDNs stay as the fallback list for the same version.
  if (runtime?.assets) {
    CDN_SOURCES.unshift(runtime.assets.js);
    CSS_SOURCES.unshift(runtime.assets.css);
  }

  // The hashes describe the npm release's bytes, which every source below
  // serves verbatim, so they apply to all of them — not only to the
  // platform's. A source whose bytes differ is a source that must not run.
  const integrity = runtime?.integrity;

  let lastError: unknown = null;

  for (let i = 0; i < CDN_SOURCES.length; i++) {
    const cdn = CDN_SOURCES[i];
    const cssCdn = CSS_SOURCES[i];

    try {
      // 2️⃣ Load CSS first
      await loadCss(cssCdn, integrity?.css);

      // 3️⃣ Load JS module
      //
      // All three ignore directives, and none of them is optional.
      //
      // `cdn` is a full URL resolved at runtime, so a bundler that tries to
      // resolve it statically cannot: webpack and Turbopack turn a dynamic
      // import with a variable specifier into a module-graph lookup and throw
      // `Cannot find module 'https://…'` at runtime — no network request is ever
      // made, and the message reads as though the CDN were at fault. Next.js
      // uses Turbopack in development and webpack in production, so an app
      // built with it failed on every CDN in the list identically.
      //
      // `@vite-ignore` alone covered only Vite. Each bundler reads its own
      // comment and ignores the others, so all three coexist and each one keeps
      // this a real runtime import.
      const module: any = integrity
        ? await loadVerifiedModule(cdn, integrity.js)
        : await import(
            /* webpackIgnore: true */
            /* turbopackIgnore: true */
            /* @vite-ignore */
            cdn
          );

      // 4️⃣ Expose globally
      // Wrap Auth so calls made before `configure()` won't throw. Instead
      // we queue them and flush once configure() is called by the provider.
      function createSafeAuth(auth: any) {
        if (!auth) return auth;
        type QItem = {
          prop: string | symbol;
          args: any[];
          resolve: (v: any) => void;
          reject: (e: any) => void;
        };
        const queue: QItem[] = [];
        let configured = false;

        // Expose a configured promise and flag on the proxy so other parts
        // of the app can wait for Auth to be configured (helps avoid errors
        // thrown by custom elements that start flows on connect).
        let resolveWhenConfigured: (() => void) | null = null;
        const whenConfigured = new Promise<void>((res) => {
          resolveWhenConfigured = res;
        });

        const proxy = new Proxy(auth, {
          get(target, prop, receiver) {
            if (prop === "configure") {
              return (...args: any[]) => {
                const res = (target as any).configure?.(...args);
                configured = true;
                try {
                  // flush queued calls
                  queue.forEach(({ prop: p, args: a, resolve, reject }) => {
                    try {
                      const fn = (target as any)[p];
                      const r = fn.apply(target, a);
                      if (r && typeof r.then === "function") {
                        r.then(resolve).catch(reject);
                      } else {
                        resolve(r);
                      }
                    } catch (err) {
                      reject(err);
                    }
                  });
                } catch (e) {
                  // ignore flushing errors
                }
                queue.length = 0;
                // mark proxy as configured and resolve the promise
                try {
                  (proxy as any).__configured = true;
                } catch (e) {
                  /* ignore */
                }
                resolveWhenConfigured?.();
                return res;
              };
            }

            const val = (target as any)[prop];
            if (typeof val === "function") {
              return (...args: any[]) => {
                if (!configured) {
                  // queue the call and return a Promise that resolves when flushed
                  return new Promise((resolve, reject) => {
                    queue.push({ prop, args, resolve, reject });
                  });
                }
                try {
                  return val.apply(target, args);
                } catch (e) {
                  // preserve throwing behavior for already-configured
                  throw e;
                }
              };
            }
            return val;
          },
        });

        // Attach the whenConfigured promise and configured flag to the proxy
        try {
          (proxy as any).__whenConfigured = whenConfigured;
          (proxy as any).__configured = configured;
        } catch (e) {
          /* ignore */
        }

        // Also patch the original `auth` object (if present) so that direct
        // imports and in-module usages get queued behavior too. This ensures
        // that calls like `Auth.startLoginflow()` won't throw even if they
        // happen before `configure()` is invoked.
        try {
          // Mark the original with the same hooks
          (auth as any).__whenConfigured = whenConfigured;
          (auth as any).__configured = configured;

          const origConfigure = (auth as any).configure;
          if (typeof origConfigure === "function") {
            (auth as any).configure = (...args: any[]) => {
              const res = origConfigure.apply(auth, args);
              configured = true;
              try {
                queue.forEach(({ prop: p, args: a, resolve, reject }) => {
                  try {
                    const fn = (auth as any)[p];
                    const r = fn.apply(auth, a);
                    if (r && typeof r.then === "function") {
                      r.then(resolve).catch(reject);
                    } else {
                      resolve(r);
                    }
                  } catch (err) {
                    reject(err);
                  }
                });
              } catch (e) {
                /* ignore */
              }
              queue.length = 0;
              try {
                (auth as any).__configured = true;
              } catch (e) {
                /* ignore */
              }
              resolveWhenConfigured?.();
              return res;
            };
          }

          const origStart = (auth as any).startLoginflow;
          if (typeof origStart === "function") {
            (auth as any).startLoginflow = (...args: any[]) => {
              if (!configured) {
                return new Promise((resolve, reject) => {
                  whenConfigured
                    .then(() => {
                      try {
                        const r = origStart.apply(auth, args);
                        if (r && typeof r.then === "function") {
                          r.then(resolve).catch(reject);
                        } else {
                          resolve(r);
                        }
                      } catch (err) {
                        reject(err);
                      }
                    })
                    .catch(() => {
                      try {
                        const r = origStart.apply(auth, args);
                        if (r && typeof r.then === "function") {
                          r.then(resolve).catch(reject);
                        } else {
                          resolve(r);
                        }
                      } catch (err) {
                        reject(err);
                      }
                    });
                });
              }

              return origStart.apply(auth, args);
            };
          }
        } catch (e) {
          /* ignore */
        }

        // When auth is configured, call an explicit retry method on any
        // sign-in/up elements that implement it. Prefer an explicit retry
        // API so elements can be idempotent and avoid duplicate flows.
        try {
          whenConfigured.then(() => {
            setTimeout(() => {
              try {
                document
                  .querySelectorAll("pont-signin, pont-signup")
                  .forEach((el) => {
                    try {
                      if ((el as any).__pontInitRetried) return;
                      (el as any).__pontInitRetried = true;
                      // Prefer an explicit retry API implemented by the element
                      // (e.g., `__pontRetryInit`) to avoid re-running the
                      // entire `connectedCallback` which may cause duplicates.
                      const retry = (el as any).__pontRetryInit;
                      if (typeof retry === "function") {
                        try {
                          retry.call(el);
                        } catch (e) {
                          console.error(e);
                        }
                        return;
                      }

                      // Fallback: only call connectedCallback if the element
                      // provides an explicit flag saying it previously failed
                      // due to missing Auth (set by our connectedCallback wrapper
                      // when we detect that specific error).
                      if ((el as any).__pontFailedForConfig) {
                        try {
                          (el as any).connectedCallback?.();
                        } catch (e) {
                          console.error(e);
                        }
                      }
                    } catch (_) {
                      // ignore per-element errors
                    }
                  });
              } catch (_) {
                /* ignore */
              }
            }, 0);
          });
        } catch (e) {
          /* ignore */
        }

        return proxy;
      }

      // Replace module exports so consumers that import `Auth` directly
      // get the safe proxy as well. Also ensure `useAuthProvider()` returns
      // the proxy.
      const realAuth = module.useAuthProvider?.();
      const safeAuth = createSafeAuth(realAuth);

      try {
        (module as any).Auth = safeAuth;
        (module as any).useAuthProvider = () => safeAuth;
      } catch (e) {
        /* ignore */
      }

      window.__pontCoreSdk = {
        ...module,
        Auth: safeAuth,
      };

      coreSdk = window.__pontCoreSdk;

      // Set only once the SDK is actually on the window, so a copy of this
      // package that sees the flag can trust what it reads next to it.
      window.__pontLoaded = true;
      window.__pontLoading = undefined;

      // Patch known elements that may start flows on connect so they wait
      // for Auth to be configured instead of throwing. This avoids noisy
      // runtime errors like "Auth.configure() must be called".
      try {
        const patchElement = (tagName: string) => {
          const ctor = customElements.get(tagName);
          if (!ctor) return;
          const proto = ctor.prototype as any;
          if (proto.__pontConfiguredPatched) return;
          proto.__pontConfiguredPatched = true;

          const orig = proto.connectedCallback;
          if (typeof orig !== "function") return;

          proto.connectedCallback = function (...args: any[]) {
            const auth = window.__pontCoreSdk?.Auth as any;
            const whenConfigured = auth?.__whenConfigured as
              | Promise<void>
              | undefined;
            const configured = !!auth?.__configured;

            if (whenConfigured && !configured) {
              // delay initial connect work until Auth is configured
              whenConfigured
                .then(() => {
                  try {
                    orig.apply(this, args);
                  } catch (e) {
                    console.error(e);
                  }
                })
                .catch(() => {
                  try {
                    orig.apply(this, args);
                  } catch (e) {
                    console.error(e);
                  }
                });
              return;
            }

            try {
              orig.apply(this, args);
            } catch (e: any) {
              // If it still throws with the configure error, retry after configured
              if (
                e &&
                typeof e.message === "string" &&
                e.message.includes("Auth.configure() must be called") &&
                whenConfigured
              ) {
                whenConfigured.then(() => {
                  try {
                    orig.apply(this, args);
                  } catch (err) {
                    console.error(err);
                  }
                });
                return;
              }
              throw e;
            }
          };
        };

        // Elements known to start auth flows on connect. Legacy only: the
        // pont2 widgets (`pont2-signin` …) start a flow only once they have a
        // client, and `<pont2-provider>` provides it only after it has called
        // `configure()`, so they never meet an unconfigured Auth. At S7, when
        // pont2 is renamed `pont-`, this goes (pontkit-core tracker E-3d).
        ["pont-signin", "pont-signup"].forEach(patchElement);
      } catch (e) {
        /* ignore patch errors */
      }

      console.log(
        `PontKit Web Components loaded (${resolvedVersion}) from:`,
        cdn,
      );

      return coreSdk;
    } catch (err) {
      console.error(`Failed loading from ${cdn}`, err);
      lastError = err;
    }
  }

  console.error(
    "❌ Failed to load PontKit web components from all CDNs.",
    lastError,
  );
  throw lastError;
}
