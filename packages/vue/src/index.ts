/**
 * Vue bindings for PontKit.
 *
 * There are no wrapper components here, and that is the point: `pont-*` are
 * custom elements, so a Vue template mounts them directly once the compiler is
 * told not to resolve them as Vue components. What this package supplies is the
 * plugin that starts the CDN load, and the generated types that make
 * `<pont-signin>` resolve in a .vue file. pont2's elements (`<pont2-signin>` …)
 * are the same: typed, and accepted by `isPontElement` / `isPont2Element`. The
 * one thing a Vue app does that the React binding does for it is inject the
 * SDK: `providerEl.sdk = Auth` (pontkit-core pont2/docs/kit/provider.md).
 *
 * The React package needs wrappers because React's DOM handling does not — it
 * passes non-primitive props as attributes and does not listen for custom
 * events. Vue does both natively.
 */
import type { App, Plugin } from "vue";
import { loadWebComponents } from "@pontive/pontkit-loader";

export { PONT_ELEMENTS } from "./elements.generated";
import { PONT_ELEMENTS } from "./elements.generated";
export { PONT2_ELEMENTS, PONT2_PREFIX } from "./pont2.generated";
import { PONT2_PREFIX } from "./pont2.generated";

/**
 * True for any pont2 tag (`pont2-*`): the app-facing ones in PONT2_ELEMENTS,
 * and the primitives and render-spec elements they contain.
 *
 * A prefix rather than a list, because a template may hold any of them (a
 * render spec, `pont2-signed-in`) and a tag Vue tries to resolve as a
 * component only warns at runtime.
 */
export function isPont2Element(tag: string): boolean {
  return tag.startsWith(PONT2_PREFIX);
}

/**
 * True for the tags Vue must leave to the browser: the wrapped legacy tags,
 * and every pont2 tag (both kits are in the one bundle).
 *
 *     app.config.compilerOptions.isCustomElement = isPontElement;
 */
export function isPontElement(tag: string): boolean {
  return (PONT_ELEMENTS as readonly string[]).includes(tag) || isPont2Element(tag);
}

export const PontKit: Plugin = {
  install(_app: App) {
    // Fire-and-forget, like the React entry. A server render has no CDN to
    // reach and loadWebComponents() returns null there rather than rejecting.
    void loadWebComponents();
  },
};

export default PontKit;
