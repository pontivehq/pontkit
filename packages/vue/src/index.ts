/**
 * Vue bindings for PontKit.
 *
 * There are no wrapper components here, and that is the point: `pont-*` are
 * custom elements, so a Vue template mounts them directly once the compiler is
 * told not to resolve them as Vue components. What this package supplies is the
 * plugin that starts the CDN load, and the generated types that make
 * `<pont-signin>` resolve in a .vue file.
 *
 * The React package needs wrappers because React's DOM handling does not — it
 * passes non-primitive props as attributes and does not listen for custom
 * events. Vue does both natively.
 */
import type { App, Plugin } from "vue";
import { loadWebComponents } from "@pontive/pontkit-loader";

export { PONT_ELEMENTS } from "./elements.generated";
import { PONT_ELEMENTS } from "./elements.generated";

/** True for the tags Vue must leave to the browser. */
export function isPontElement(tag: string): boolean {
  return (PONT_ELEMENTS as readonly string[]).includes(tag);
}

export const PontKit: Plugin = {
  install(_app: App) {
    // Fire-and-forget, like the React entry. A server render has no CDN to
    // reach and loadWebComponents() returns null there rather than rejecting.
    void loadWebComponents();
  },
};

export default PontKit;
