import { loadWebComponents } from "./load-web-components";

let coreSdkLoadPromise: Promise<void> | null = null;

/**
 * Ensures the core SDK is loaded and the global functions are available.
 * Returns a promise that resolves when the SDK is ready.
 */
export async function ensureCoreSdkLoaded(): Promise<void> {
  // Nothing to ensure without a browser, and the check below would throw before
  // reaching loadWebComponents' own guard.
  if (typeof window === "undefined") {
    return;
  }

  // If the functions already exist, we're done.
  if (window.__pontCoreSdk?.openAccountSettingsModal) {
    return;
  }

  // Otherwise, start loading the SDK if not already loading.
  if (!coreSdkLoadPromise) {
    coreSdkLoadPromise = loadWebComponents()
      .then(() => {
        // The first SDK script attaches the functions synchronously when it executes.
        if (!window.__pontCoreSdk?.openAccountSettingsModal) {
          console.warn(
            "[pontive-react] Core sdk loaded but modal functions are missing.",
          );
        }
      })
      .catch((err) => {
        console.error("[pontive-react] Failed to load core SDK:", err);
        throw err;
      });
  }

  await coreSdkLoadPromise;
}
