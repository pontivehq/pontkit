/**
 * Vue bindings for PontKit.
 *
 * There are no wrapper components here, and that is the point: `pont-*` are
 * custom elements, so a Vue template mounts them directly once the compiler is
 * told not to resolve them as Vue components. What this package supplies is
 * the plugin that starts the CDN load, and the generated types that make
 * `<pont-signin>` resolve in a .vue file. The one thing a Vue app does that the
 * React binding does for it is inject the SDK into the provider:
 * `providerEl.sdk = Auth`, from `@pontive/oidc-client` (pontkit-core
 * docs/kit/provider.md).
 *
 * The React package needs wrappers because React's DOM handling does not: it
 * passes non-primitive props as attributes and does not listen for custom
 * events. Vue does both natively.
 */
import type { App, Plugin } from "vue";
import { loadWebComponents } from "@pontive/pontkit-loader";
import { PONT_PREFIX } from "./elements.generated";

export { PONT_ELEMENTS, PONT_PREFIX } from "./elements.generated";

/**
 * True for every PontKit tag (`pont-*`): the app-facing ones in PONT_ELEMENTS,
 * and the primitives and render-spec elements they contain.
 *
 * A prefix rather than a list, because a template may hold any of them (a
 * render spec, `pont-signed-in`) and a tag Vue tries to resolve as a component
 * only warns at runtime.
 *
 *     app.config.compilerOptions.isCustomElement = isPontElement;
 */
export function isPontElement(tag: string): boolean {
  return tag.startsWith(PONT_PREFIX);
}

export const PontKit: Plugin = {
  install(_app: App) {
    // Fire-and-forget, like the React entry. A server render has no CDN to
    // reach and loadWebComponents() returns null there rather than rejecting.
    void loadWebComponents();
  },
};

export default PontKit;
