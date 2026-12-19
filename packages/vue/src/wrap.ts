import {
  Fragment,
  Teleport,
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  onUpdated,
  shallowRef,
  type DefineSetupFnComponent,
  type SlotsType,
  type VNode,
} from "vue";
import { loadWebComponents, type PageRuntimeConfig } from "@pontive/pontkit-loader";

/**
 * Vue components over the custom elements the core SDK defines.
 *
 * The rule `@pontive/react`'s wrapper lives by holds here too: **Vue owns the
 * tag, the element owns everything inside it.** The component renders the
 * tag and nothing the element will touch, so Vue's picture of the DOM never
 * disagrees with the browser's.
 *
 * What the component adds over writing `<pont-signin>` in a template:
 *
 * - **Inputs as properties, once defined.** Vue picks between a property and
 *   an attribute by testing `key in element`, and the definitions arrive from
 *   a CDN after the first render, so an object input (`items`, `headers`,
 *   `api`) would be written as the attribute `"[object Object]"`. And a
 *   property assigned before the upgrade is an own property that shadows
 *   Lit's accessor. So every input is assigned as a property, after
 *   `customElements.whenDefined()`, and again on each update when it changed.
 * - **Events as listeners.** A template's `@flow-response` reaches the
 *   component as `onFlowResponse`; it is called with the DOM event itself, so
 *   a cancelable one can be `preventDefault()`ed.
 * - **No compiler option.** The app needs no `isCustomElement`: `h()` renders
 *   the tag as an element and never tries to resolve it as a component.
 */

/** Attributes Vue sets on the tag itself, because they are the DOM's, not the element's inputs. */
const DOM_ATTRS = new Set(["class", "style", "id", "slot"]);

/** `app-id` in a template and `appId` in `h()` are one input: the element's property is camelCase. */
const camel = (key: string) => key.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** What a wrapper says about its element (generated, see tools/gen-wrappers). */
export interface WrapOptions {
  /** Listener name -> DOM event: `onFlowResponse` -> `pont-flow-response`. */
  events?: Readonly<Record<string, string>>;
  /** Whether the element honours the `[part="fallback"]` contract (the `fallback` slot). */
  fallback?: boolean;
  /** Starts the CDN load on mount. */
  provider?: boolean;
}

/** The slots a wrapper takes: children, and a flow widget's placeholder until its first screen. */
export type PontSlots = SlotsType<{ default?: () => VNode[]; fallback?: () => VNode[] }>;

/**
 * A wrapper component, typed by its props. Its instance exposes the element
 * once mounted: `ref="signin"` then `signin.value?.element`.
 */
export type PontComponent<T extends HTMLElement, P extends Record<string, unknown>> = DefineSetupFnComponent<
  P,
  {},
  PontSlots
> & { __element?: T };

type Listener = (event: Event) => void;

function callListener(value: unknown, event: Event): void {
  if (typeof value === "function") (value as Listener)(event);
  else if (Array.isArray(value)) for (const f of value) if (typeof f === "function") (f as Listener)(event);
}

/** `pont-account-menu` -> `PontAccountMenu`, the component's name in devtools. */
function componentName(tagName: string): string {
  return tagName.replace(/(^|-)([a-z0-9])/g, (_, __, c: string) => c.toUpperCase());
}

export function wrap<T extends HTMLElement, P extends object = {}>(
  tagName: string,
  options: WrapOptions = {},
): PontComponent<T, P & Record<string, unknown>> {
  const events = options.events ?? {};
  const eventProps = new Set(Object.keys(events));
  const isProvider = !!options.provider;
  const fallbackAllowed = !!options.fallback;

  const component = defineComponent({
    name: componentName(tagName),
    inheritAttrs: false,
    slots: Object as PontSlots,
    setup(_props, { attrs, slots, expose }) {
      const element = shallowRef<T | null>(null);
      const fallbackHost = shallowRef<HTMLElement | null>(null);
      // What was last assigned, so an unchanged value does not re-render the element.
      const assigned: Record<string, unknown> = {};
      const removers: Array<() => void> = [];
      let defined = false;
      let unmounted = false;

      expose({ element });

      /** The element's inputs, from the attributes Vue hands the component. */
      function inputs(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const [raw, value] of Object.entries(attrs)) {
          if (DOM_ATTRS.has(raw)) continue;
          const key = camel(raw);
          if (eventProps.has(key)) continue;
          // The binding's, not the element's: it goes to the loader.
          if (isProvider && key === "runtimeConfig") continue;
          out[key] = value;
        }
        return out;
      }

      function assign(): void {
        const el = element.value;
        if (!el || !defined || unmounted) return;
        for (const [key, value] of Object.entries(inputs())) {
          if (key in assigned && assigned[key] === value) continue;
          try {
            (el as unknown as Record<string, unknown>)[key] = value;
            assigned[key] = value;
          } catch {
            // A read-only property on the element is the element's business.
          }
        }
      }

      // Mounted hooks run in the same flush as the patch that connected the
      // element, before Lit's first update (a microtask): the inputs, the
      // listeners and the placeholder are all in place for it.
      onMounted(() => {
        const el = element.value;
        if (!el) return;

        // Listening needs no definition: an un-upgraded element is an event target.
        for (const [prop, type] of Object.entries(events)) {
          // Read when the event fires: the latest listener, with no re-subscribing.
          const listener = (event: Event) => callListener((attrs as Record<string, unknown>)[prop], event);
          el.addEventListener(type, listener);
          removers.push(() => el.removeEventListener(type, listener));
        }

        if (customElements.get(tagName)) {
          defined = true;
          assign();
        } else {
          void customElements.whenDefined(tagName).then(() => {
            defined = true;
            assign();
          });
        }

        // The placeholder lives in a node built here and handed to the
        // element, which removes it at its first screen; the slot's content is
        // teleported into it, so Vue never owns a node the element deletes.
        if (fallbackAllowed && slots.fallback) {
          const host = document.createElement("div");
          host.setAttribute("part", "fallback");
          el.prepend(host);
          fallbackHost.value = host;
        }

        // The provider is the one component every app mounts: the honest
        // place to start the CDN fetch. Only the first call on a page decides.
        if (isProvider) {
          const domain = typeof attrs.domain === "string" ? attrs.domain : undefined;
          const runtimeConfig = (attrs.runtimeConfig ?? attrs["runtime-config"]) as PageRuntimeConfig | undefined;
          loadWebComponents({ domain, runtimeConfig }).catch(console.error);
        }
      });

      onUpdated(assign);

      onBeforeUnmount(() => {
        unmounted = true;
        for (const remove of removers.splice(0)) remove();
        // A no-op once the element has removed it, which is the ordinary case.
        fallbackHost.value?.remove();
      });

      return () => {
        const domAttrs: Record<string, unknown> = {};
        for (const key of DOM_ATTRS) if (key in attrs) domAttrs[key] = (attrs as Record<string, unknown>)[key];

        const tag = h(tagName, { ...domAttrs, ref: element }, slots.default?.() ?? []);
        const host = fallbackHost.value;
        // Always a fragment of two, so the teleport's arrival patches the tag
        // in place rather than replacing it with a new element. The teleport
        // sits beside the tag, not in it: its anchors are Vue's to keep.
        return h(Fragment, [tag, host && slots.fallback ? h(Teleport, { to: host }, slots.fallback()) : null]);
      };
    },
  });

  return component as unknown as PontComponent<T, P & Record<string, unknown>>;
}
