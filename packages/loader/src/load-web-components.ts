import { PONTKIT_CORE_VERSION } from "./pontkit-core-version";
import {
  fetchRuntimeConfig,
  parseRuntimeConfig,
  type PageRuntimeConfig,
  type RuntimeConfig,
} from "./runtime-config";

let core: any = null;

// The load in flight, if any. This is the guard, and it is a promise rather
// than a boolean on purpose: a flag set before the first `await` let a second
// concurrent caller return `core` while it was still null and carry on as if
// it were ready. A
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
// (GET /v1/frontend/runtime-config, see ./runtime-config.ts), so an embedded widget
// renders with the same bundle the hosted login pages do, and a canary or a
// promotion reaches it without a rebuild. PONTKIT_CORE_VERSION — the exact
// release this package was built and tested with — is the fallback when that
// endpoint cannot be read.
const FALLBACK_VERSION = PONTKIT_CORE_VERSION;

/**
 * Where the release is loaded from, in the order tried: the platform's own
 * asset location when the runtime config names one, then the public CDNs for
 * the same version (the stamped one without a config), each with the
 * release's hashes.
 */
function kitSources(runtime: RuntimeConfig | null): { js: string[]; css: string[]; integrity?: { js: string; css: string } } {
  const version = runtime?.pontkit_version ?? FALLBACK_VERSION;
  const js = CDN_TEMPLATES.map((fn) => fn(version));
  const css = CSS_TEMPLATES.map((fn) => fn(version));

  // The platform's own asset location goes first when it names one; the public
  // CDNs stay as the fallback list for the same version.
  if (runtime?.assets) {
    js.unshift(runtime.assets.js);
    css.unshift(runtime.assets.css);
  }

  // The hashes describe the npm release's bytes, which every source serves
  // verbatim, so they apply to all of them — not only to the platform's. A
  // source whose bytes differ is a source that must not run.
  return { js, css, integrity: runtime?.integrity };
}

/** What the page should fetch early, as the loader will ask for it. */
export interface KitPreloads {
  /** The module: fetch it as a module script (`modulepreload`), CORS, with `integrity` when there is one. */
  module: { href: string; integrity?: string };
  /** The stylesheet: CORS with `integrity` when there is one, else a plain stylesheet fetch. */
  style: { href: string; integrity?: string };
}

/**
 * The module and stylesheet the loader will try first for the runtime config
 * the page arrived with, for a server renderer to name in the page's head so
 * the browser fetches them with the HTML. Null when the config is not one the
 * loader would trust: the loader then asks for its own, and what it loads is
 * not known yet.
 */
export function kitPreloads(page: PageRuntimeConfig | undefined): KitPreloads | null {
  const runtime = page ? parseRuntimeConfig(page.body) : null;
  if (!runtime) return null;
  const { js, css, integrity } = kitSources(runtime);

  return {
    module: { href: js[0]!, ...(integrity ? { integrity: integrity.js } : {}) },
    style: { href: css[0]!, ...(integrity ? { integrity: integrity.css } : {}) },
  };
}

/**
 * Starts fetching the module while the stylesheet loads. It is not run: the
 * script that follows takes it from the browser's module map, after the
 * stylesheet, so the elements never render unstyled. Nothing where the browser
 * has no `modulepreload`; a failed preload only means the script fetches it.
 */
function preloadModule(url: string, integrity?: string) {
  const link = document.createElement("link");
  if (!link.relList?.supports?.("modulepreload")) return;
  link.rel = "modulepreload";
  link.href = url;
  link.crossOrigin = "anonymous";
  if (integrity) link.integrity = integrity;
  document.head.appendChild(link);
}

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
      reject(new Error(`pontkit-core module at ${url} failed to load or did not match its integrity hash`));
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

/** What the caller knows that decides which release loads. */
export interface LoadWebComponentsOptions {
  /**
   * The provider's `domain`. A path on this origin (`/api/auth`, `/__pontive`)
   * is where the platform's runtime config is read first. Only the first call
   * on a page decides: later ones share its load.
   */
  domain?: string;
  /**
   * The runtime config the app's server read for the page (`@pontive/server`'s
   * `providerProps().runtimeConfig`). When the loader trusts it, nothing is
   * asked for: the release loads at once, and pontkit-core's provider reads the
   * instance's settings from it (pontive-spec 52 §14.5, C1). Otherwise the
   * runtime config is read as without it.
   */
  runtimeConfig?: PageRuntimeConfig;
}

export async function loadWebComponents(options: LoadWebComponentsOptions = {}): Promise<any> {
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
    return window.__pontCore;
  }

  // Another copy of this package on the same page is loading right now.
  if (window.__pontLoading) {
    return window.__pontLoading;
  }

  if (!loadPromise) {
    loadPromise = loadFromCdn(options.domain, options.runtimeConfig).catch((err) => {
      loadPromise = null;
      window.__pontLoading = undefined;
      throw err;
    });

    window.__pontLoading = loadPromise;
  }

  return loadPromise;
}

async function loadFromCdn(domain: string | undefined, page: PageRuntimeConfig | undefined): Promise<any> {
  // The page's own answer when it is one the loader trusts, and then also
  // pontkit-core's, put where its provider looks before the kit is imported.
  const given = page && typeof page.url === "string" ? parseRuntimeConfig(page.body) : null;
  if (given && page) window.__pontRuntimeConfig = { url: page.url, body: page.body };
  const runtime = given ?? (await fetchRuntimeConfig({ domain }));
  const resolvedVersion = runtime?.pontkit_version ?? FALLBACK_VERSION;

  const sources = kitSources(runtime);
  const CDN_SOURCES = sources.js;
  const CSS_SOURCES = sources.css;
  const integrity = sources.integrity;

  let lastError: unknown = null;

  for (let i = 0; i < CDN_SOURCES.length; i++) {
    const cdn = CDN_SOURCES[i];
    const cssCdn = CSS_SOURCES[i];

    try {
      // The module is fetched while the stylesheet loads, and run after it,
      // so the elements never render unstyled.
      preloadModule(cdn, integrity?.js);
      await loadCss(cssCdn, integrity?.css);

      // Then the module.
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

      // The elements define themselves on import. The module is kept on the
      // window so a second copy of this package on the page (two bindings,
      // two bundles) answers from it instead of loading the bundle again.
      // There is no SDK in it: the provider element is given one by its host
      // (the React `PontiveProvider` injects @pontive/oidc-client's `Auth`).
      window.__pontCore = module;
      core = module;

      // Set only once the module is on the window, so a copy of this package
      // that sees the flag can trust what it reads next to it.
      window.__pontLoaded = true;
      window.__pontLoading = undefined;

      console.log(
        `PontKit Web Components loaded (${resolvedVersion}) from:`,
        cdn,
      );

      return core;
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
