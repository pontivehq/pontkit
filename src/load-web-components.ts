let webComponentsLoaded = false;
let coreSdk: any = null;

const PACKAGE_NAME = "@saasbase-io/core-elements";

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

// Fallback (old behavior)
const FALLBACK_VERSION = "^1";

/**
 * Resolve latest compatible 1.x.x version via jsDelivr metadata
 */
async function resolveLatestV1Version(): Promise<string | null> {
  try {
    const res = await fetch(
      `https://data.jsdelivr.com/v1/package/npm/${PACKAGE_NAME}`,
      { cache: "no-cache" }
    );

    if (!res.ok) return null;

    const data = await res.json();

    const versions: string[] = data.versions.filter((v: string) =>
      v.startsWith("1.")
    );

    return versions.length ? versions[0] : null;
  } catch {
    return null;
  }
}

function loadCss(url: string) {
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = url;
    link.onload = () => resolve();
    link.onerror = (err) => reject(err);
    document.head.appendChild(link);
  });
}

export async function loadWebComponents() {
  if (webComponentsLoaded) return coreSdk;
  webComponentsLoaded = true;

  if (window.__saasbaseElementsLoaded) {
    return window.__saasbaseCoreSdk;
  }

  window.__saasbaseElementsLoaded = true;

  // 1️⃣ Try resolving exact version
  const resolvedVersion = (await resolveLatestV1Version()) ?? FALLBACK_VERSION;

  const CDN_SOURCES = CDN_TEMPLATES.map((fn) => fn(resolvedVersion));
  const CSS_SOURCES = CSS_TEMPLATES.map((fn) => fn(resolvedVersion));

  let lastError: unknown = null;

  for (let i = 0; i < CDN_SOURCES.length; i++) {
    const cdn = CDN_SOURCES[i];
    const cssCdn = CSS_SOURCES[i];

    try {
      // 2️⃣ Load CSS first
      await loadCss(cssCdn);

      // 3️⃣ Load JS module
      const module: any = await import(/* @vite-ignore */ cdn);

      // 4️⃣ Expose globally
      // Wrap Auth so calls made before `configure()` won't throw. Instead
      // we queue them and flush once configure() is called by the provider.
      function createSafeAuth(auth: any) {
        if (!auth) return auth;
        const queue: Array<{ prop: string | symbol; args: any[] }> = [];
        let configured = false;

        const proxy = new Proxy(auth, {
          get(target, prop, receiver) {
            if (prop === "configure") {
              return (...args: any[]) => {
                const res = (target as any).configure?.(...args);
                configured = true;
                try {
                  queue.forEach(({ prop: p, args: a }) => {
                    const fn = (target as any)[p];
                    if (typeof fn === "function") fn.apply(target, a);
                  });
                } catch (e) {
                  // ignore flushing errors
                }
                queue.length = 0;
                return res;
              };
            }

            const val = (target as any)[prop];
            if (typeof val === "function") {
              return (...args: any[]) => {
                if (!configured) {
                  // queue the call and return undefined to avoid throwing.
                  queue.push({ prop, args });
                  return;
                }
                return val.apply(target, args);
              };
            }
            return val;
          },
        });

        return proxy;
      }

      const realAuth = module.useAuthProvider?.();
      const safeAuth = createSafeAuth(realAuth);

      window.__saasbaseCoreSdk = {
        ...module,
        Auth: safeAuth,
      };

      coreSdk = window.__saasbaseCoreSdk;

      console.log(
        `SaaSBase Web Components loaded (${resolvedVersion}) from:`,
        cdn
      );

      return coreSdk;
    } catch (err) {
      console.error(`Failed loading from ${cdn}`, err);
      lastError = err;
    }
  }

  console.error(
    "❌ Failed to load SaaSBase web components from all CDNs.",
    lastError
  );
  throw lastError;
}
