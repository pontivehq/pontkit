import React, {
  createElement,
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { loadWebComponents } from "@pontive/pontkit-loader";
import type { ProviderProps as ReactProviderProps } from "./types";

/**
 * React components over the custom elements the core SDK defines.
 *
 * One rule holds this file together, and every bug it used to have was a
 * violation of it: **React owns the tag, the element owns everything inside it,
 * and React never reconciles a node the element touches.**
 *
 * The version this replaces built `<pont-provider>` with `document.createElement`
 * and then spliced it into the page by hand:
 *
 *     parent.replaceChild(providerEl, container);
 *     providerEl.appendChild(container);
 *
 * That moves a div React rendered, and owns, underneath an element React has
 * never heard of. React keeps its own picture of the DOM and does not re-read
 * it, so from that moment its picture said the container was a child of
 * `<body>` while the browser said it was a child of `<pont-provider>`. The two
 * disagreed silently until React next placed a node against that container:
 *
 *     NotFoundError: Failed to execute 'insertBefore' on 'Node': the node
 *     before which the new node is to be inserted is not a child of this node.
 *
 * The throw lands in React's commit phase, which has no recovery — the tree is
 * abandoned mid-commit and the application disappears from the page. In a
 * Next.js app it fired on the first client-side navigation, so signing in
 * appeared to work and then left a blank document behind.
 *
 * Rendering the tag is both the fix and the simpler thing. A custom element is
 * inert until its definition arrives and upgrades in place when it does, so
 * there is nothing to wait for and nothing to move; the `sdkReady` gate that
 * used to hold every widget back until the CDN answered bought nothing and is
 * gone with it. Widgets now server-render as empty tags and fill themselves in
 * on upgrade, which is what a custom element is for.
 */

/**
 * Props React sets itself, because they are ordinary DOM attributes rather than
 * component inputs. Everything else is assigned as a property — see below for
 * why that distinction cannot be left to React.
 */
const DOM_PROPS = new Set(["className", "style", "id", "slot"]);

type UnknownProps = Record<string, unknown>;

/**
 * Everything here has to be in place before the element's first update, and a
 * passive effect is not.
 *
 * Lit schedules its update as a microtask when the element connects, which is
 * during React's commit; passive effects are flushed in a later task. On a cold
 * load nobody notices, because the element is waiting on the CDN and a network
 * round trip. On a client-side navigation, where the provider has already
 * resolved the session, the element updates and goes looking for its
 * placeholder immediately — and a placeholder created in a passive effect does
 * not exist yet, so the element never removes it and it stays on screen over
 * the finished widget. A layout effect runs synchronously in the commit, before
 * the stack unwinds and Lit's microtask gets its turn.
 *
 * On a server there is no layout to read, and React warns about useLayoutEffect
 * for that reason. useEffect is the same no-op without the noise.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

/**
 * What a pont2 wrapper says about its element (generated, see
 * tools/gen-wrappers). The legacy wrappers pass none.
 */
export interface WrapOptions {
  /**
   * Callback prop -> DOM event. pont2 elements report through events where
   * the legacy ones took callback properties, so these props are listened
   * for instead of assigned, and the callback gets the event itself (a
   * cancelable one can be `preventDefault()`ed).
   */
  events?: Readonly<Record<string, string>>;
  /** Whether the element honours the `[part="fallback"]` contract. */
  fallback?: boolean;
  /** Starts the CDN load on mount, as the legacy provider does. */
  provider?: boolean;
}

/**
 * A pont2 wrapper: `wrap()` with the element's options, typed by `P` alone.
 * Children and `fallback` are whatever its props type says, because only the
 * provider takes children and only the flow widgets honour a fallback.
 */
export function wrapPont2<T extends HTMLElement, P = {}>(
  tagName: string,
  options: WrapOptions,
) {
  return wrap<T, P>(tagName, options) as unknown as React.ForwardRefExoticComponent<
    React.PropsWithoutRef<P> & React.RefAttributes<T>
  >;
}

export function wrap<T extends HTMLElement, P = {}>(
  tagName: string,
  options?: WrapOptions,
) {
  type Props = P &
    React.RefAttributes<T> &
    (P extends ReactProviderProps
      ? { children?: React.ReactNode }
      : {
          children?: React.ReactNode;
          fallback?: React.ReactNode | null;
        });

  const isProvider = tagName === "pont-provider" || !!options?.provider;
  const events = options?.events ?? {};
  const eventProps = new Set(Object.keys(events));
  const fallbackAllowed = options ? !!options.fallback : true;

  return forwardRef<T, Props>((props, forwardedRef) => {
    const elementRef = useRef<T | null>(null);
    const assigned = useRef<UnknownProps>({});
    // The latest callbacks, read when an event fires, so a new function on
    // every render does not re-subscribe.
    const callbacks = useRef<UnknownProps>({});
    const [fallbackHost, setFallbackHost] = useState<HTMLElement | null>(null);

    const { fallback, children, ...rest } = props as UnknownProps & {
      fallback?: React.ReactNode;
      children?: React.ReactNode;
    };

    const domProps: UnknownProps = {};
    const elementProps: UnknownProps = {};

    const eventCallbacks: UnknownProps = {};

    for (const [key, value] of Object.entries(rest)) {
      if (eventProps.has(key)) eventCallbacks[key] = value;
      else (DOM_PROPS.has(key) ? domProps : elementProps)[key] = value;
    }

    callbacks.current = eventCallbacks;

    // The provider is the one component every app mounts, which makes it the
    // honest place to start the CDN fetch. Importing the root entry also kicks
    // it off, but the React entry can be imported on its own.
    useEffect(() => {
      if (!isProvider) return;
      loadWebComponents().catch(console.error);
    }, []);

    /**
     * Component inputs are assigned as DOM properties, once the tag is defined.
     *
     * Both halves of that matter. An attribute can only ever hold a string, so
     * `env` and `menuItems` cannot travel as one — and React 19's own custom
     * element support does not save us here, because it chooses between
     * property and attribute by testing `'env' in element`. The definitions
     * arrive from a CDN long after React first renders, so that test runs
     * against an un-upgraded element, finds no property, and writes the
     * attribute `env="[object Object]"` for Lit to try to parse.
     *
     * Waiting for the definition is the other half. Assigning to an element
     * that has not upgraded writes an own property, and Lit's accessor — added
     * to the prototype at upgrade — is then shadowed by it for good: the value
     * sits on the element in plain sight and the component never observes it.
     */
    useIsomorphicLayoutEffect(() => {
      const el = elementRef.current;
      if (!el) return;

      let cancelled = false;

      function assign() {
        if (cancelled || !el) return;

        for (const [key, value] of Object.entries(elementProps)) {
          // Re-assigning an unchanged value would still mark the property
          // dirty and re-render the element on every React render.
          if (assigned.current[key] === value) continue;

          try {
            (el as unknown as UnknownProps)[key] = value;
            assigned.current[key] = value;
          } catch {
            // A read-only property on the element is the element's business.
          }
        }
      }

      if (customElements.get(tagName)) assign();
      else void customElements.whenDefined(tagName).then(assign);

      return () => {
        cancelled = true;
      };
    });

    /**
     * The element's events, mapped to callback props (pont2 only).
     *
     * Subscribed in a layout effect, like the properties above, so an event
     * fired during the element's first update is not missed. Listening needs
     * no definition: an un-upgraded element is still an event target.
     */
    useIsomorphicLayoutEffect(() => {
      const el = elementRef.current;
      if (!el || eventProps.size === 0) return;

      const listeners = Object.entries(events).map(([prop, type]) => {
        const listener = (event: Event) => {
          const callback = callbacks.current[prop];
          if (typeof callback === "function") callback(event);
        };
        el.addEventListener(type, listener);
        return () => el.removeEventListener(type, listener);
      });

      return () => listeners.forEach((remove) => remove());
    }, []);

    /**
     * The fallback is rendered through a portal into a node built by hand.
     *
     * Every widget looks for a `[part="fallback"]` child once it has something
     * real to show, and removes it — that is the placeholder's whole contract,
     * and `[pont-signin] fallback not found yet` on repeat is that search coming
     * up empty. But a React child that something else deletes is the same
     * desynchronised DOM described at the top of this file, so React cannot own
     * the node it hands over.
     *
     * A portal splits the difference: the host div is ours to give away, while
     * the content inside it stays an ordinary part of the React tree. When the
     * element deletes the host, React's nodes go with it into a detached
     * subtree it can still unmount from safely.
     *
     * The host is built after mount rather than during render, and that is not
     * a stylistic choice. Building it during render means branching on
     * `typeof document`, so the server renders no portal and the client's
     * hydration render does — React compares the two and reports
     *
     *     Hydration failed because the server rendered HTML didn't match the
     *     client
     *
     * naming the placeholder as the extra node. Creating it here keeps the
     * first client render identical to the server's; the state update below is
     * flushed synchronously before paint, so the placeholder still lands ahead
     * of the element's first update.
     *
     * The cost is that the placeholder does not server-render. The window it
     * covers is the CDN fetch, which is far longer than the one before
     * hydration, so this is nearly all of what the placeholder was for.
     */
    useIsomorphicLayoutEffect(() => {
      const el = elementRef.current;
      if (!el || fallback == null || !fallbackAllowed) return;

      const host = document.createElement("div");
      host.setAttribute("part", "fallback");
      el.prepend(host);
      setFallbackHost(host);

      return () => {
        // A no-op once the element has removed it, which is the ordinary case.
        host.remove();
        setFallbackHost(null);
      };
    }, [fallback == null]);

    function setRef(el: T | null) {
      elementRef.current = el;

      if (typeof forwardedRef === "function") forwardedRef(el);
      else if (forwardedRef) forwardedRef.current = el;
    }

    return createElement(
      tagName,
      { ...domProps, ref: setRef },
      children ?? null,
      fallbackHost ? createPortal(fallback, fallbackHost) : null,
    );
  });
}
