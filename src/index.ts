// src/index.ts
import { loadWebComponents } from "@/load-web-components";

// trigger CDN load immediately when the package is imported
loadWebComponents().catch((err) =>
  console.error("Failed to load SaaSBase web components:", err)
);

export { loadWebComponents };
export * from "@/types";
