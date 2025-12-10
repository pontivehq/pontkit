let webComponentsLoaded = false;
let coreSdk: any = null;

const CDN_SOURCES = [
  "https://cdn.jsdelivr.net/npm/@saasbase-io/core-elements@1.0.1/dist/index.mjs",
  "https://unpkg.com/@saasbase-io/core-elements@1.0.1/dist/index.mjs",
  "https://esm.sh/@saasbase-io/core-elements@1.0.1/dist/index.mjs",
];

// Corresponding CSS URLs
const CSS_SOURCES = [
  "https://cdn.jsdelivr.net/npm/@saasbase-io/core-elements@latest/dist/styles.css",
  "https://unpkg.com/@saasbase-io/core-elements@latest/dist/styles.css",
  "https://esm.sh/@saasbase-io/core-elements@latest/dist/styles.css",
];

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

  let lastError: unknown = null;

  for (let i = 0; i < CDN_SOURCES.length; i++) {
    const cdn = CDN_SOURCES[i];
    const cssCdn = CSS_SOURCES[i];
    try {
      // 1️⃣ Load CSS first
      await loadCss(cssCdn);

      // 2️⃣ Load JS module dynamically
      const module: any = await import(/* @vite-ignore */ cdn);

      // 3️⃣ Attach exports to a global object
      window.__saasbaseCoreSdk = {
        ...module,
        Auth: module.useAuthProvider?.(), // expose Auth via global
      };

      coreSdk = window.__saasbaseCoreSdk;

      console.log("SaaSBase Web Components loaded successfully from:", cdn);
      console.log("module", module);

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
