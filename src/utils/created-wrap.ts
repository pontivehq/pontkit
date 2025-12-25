import React, {
  forwardRef,
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
} from "react";
import { loadWebComponents } from "../load-web-components";
import type { ProviderProps as ReactProviderProps } from "@/types";

let sdkReady = false;
let resolveSdkReady: (() => void) | null = null;
const sdkReadyPromise = new Promise<void>((resolve) => {
  resolveSdkReady = () => {
    sdkReady = true;
    resolve();
  };
});

export function wrap<T extends HTMLElement, P = {}>(
  tagName: string,
  _defaultClass: new () => T
) {
  type Props = P &
    React.RefAttributes<T> &
    (P extends ReactProviderProps
      ? { children?: React.ReactNode }
      : {
          children?: React.ReactNode;
          fallback?: React.ReactNode | null;
          fallbackChildren?: boolean;
        });

  return forwardRef<T, Props>((props, ref) => {
    const [ready, setReady] = useState(sdkReady);
    const elementRef = useRef<T | null>(null);

    const isProvider = tagName === "sb-provider";
    const containerRef = useRef<HTMLElement | null>(null);
    const providerAttached = useRef(false);
    const providerElRef = useRef<HTMLElement | null>(null);

    useEffect(() => {
      if (isProvider) {
        if (!sdkReady) {
          loadWebComponents()
            .then(async () => {
              if (!customElements.get("sb-provider")) {
                await customElements.whenDefined("sb-provider");
              }
              resolveSdkReady?.();
              setReady(true);
            })
            .catch(console.error);
        } else {
          setReady(true);
        }
        return;
      }

      if (!sdkReady) {
        sdkReadyPromise.then(() => {
          customElements.whenDefined(tagName).then(() => {
            setReady(true);
          });
        });
      } else {
        setReady(true);
      }
    }, []);

    // When this is a provider we render a stable, layout-transparent container
    // for children and only insert the real <sb-provider> element in the DOM
    // when the SDK is ready. This avoids replacing child nodes (and causing
    // React to remount them) which would restart animations and effects.
    useLayoutEffect(() => {
      if (!isProvider) return;
      const container = containerRef.current;
      if (!ready || !container || providerAttached.current) return;

      const providerEl = document.createElement(tagName) as HTMLElement & any;

      // copy props onto the element as properties (mirrors previous behavior)
      try {
        Object.keys(rest).forEach((k) => {
          try {
            (providerEl as any)[k] = (rest as any)[k];
          } catch (e) {
            // ignore property set errors
          }
        });
      } catch (_) {}

      // mark as loaded
      try {
        (providerEl as any).loaded = true;
        providerEl.setAttribute?.("data-loaded", "true");
      } catch (e) {
        /* ignore */
      }

      // Replace the container in-place with the provider then move the
      // container inside the provider. Because the container DOM node is
      // preserved, React's child nodes are not remounted.
      const parent = container.parentNode;
      if (parent) {
        parent.replaceChild(providerEl, container);
        providerEl.appendChild(container);
      }

      providerAttached.current = true;
      providerElRef.current = providerEl;
      elementRef.current = providerEl as any;
      // expose to caller ref
      if (typeof ref === "function") ref(providerEl as any);
      else if (ref && "current" in (ref as any))
        (ref as any).current = providerEl;

      return () => {
        // cleanup: if the provider is still attached, restore the container
        if (providerAttached.current) {
          try {
            const currentProvider = providerElRef.current;
            if (currentProvider && currentProvider.parentNode) {
              const cont = container;
              currentProvider.parentNode.replaceChild(cont, currentProvider);
            }
          } catch (e) {
            /* ignore */
          }
          providerAttached.current = false;
          providerElRef.current = null;
          elementRef.current = null;
        }
      };
    }, [ready]);

    useEffect(() => {
      if (ready && elementRef.current) {
        try {
          // set a JS-visible property and attribute for consumers
          (elementRef.current as any).loaded = true;
          elementRef.current.setAttribute?.("data-loaded", "true");
        } catch (e) {
          /* ignore */
        }
      }
    }, [ready]);

    // Sync prop updates to the attached provider element if it's already
    // inserted into the DOM. This keeps properties in sync without causing
    // React to replace or remount children.
    useEffect(() => {
      if (!isProvider || !providerElRef.current) return;
      try {
        Object.keys(rest).forEach((k) => {
          try {
            (providerElRef.current as any)[k] = (rest as any)[k];
          } catch (e) {
            // ignore
          }
        });
      } catch (_) {}
    });

    // For providers we deliberately do NOT accept `fallback` or
    // `fallbackChildren` — providers always render their children while the
    // SDK loads. For other elements we keep the previous behavior.
    let fallback: any;
    let children: any;
    let fallbackChildren = false;
    let rest: any;
    if (isProvider) {
      ({ children, ...rest } = props as any);
    } else {
      ({
        fallback,
        children,
        fallbackChildren = false,
        ...rest
      } = props as any);
    }

    function setRef(el: T | null) {
      elementRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref && "current" in (ref as any)) (ref as any).current = el;
    }

    if (!ready) {
      if (isProvider) {
        // Render a layout-transparent container that preserves the DOM
        // identity of children while we wait for the CDN. Providers do not
        // support `fallback` so we always render the children only.
        return React.createElement(
          "div",
          { ref: containerRef, style: { display: "contents" } },
          children ?? null
        );
      }

      return fallbackChildren ? children ?? null : fallback ?? null;
    }

    // When ready, if this is a provider we still render the stable container.
    // The real <sb-provider> is inserted around it via DOM manipulation in
    // `useLayoutEffect` so React doesn't remount children.
    if (isProvider) {
      return React.createElement(
        "div",
        { ref: containerRef, style: { display: "contents" } },
        children ?? null
      );
    }

    // Do not pass `fallback` downstream to the custom element
    return React.createElement(
      tagName,
      { ...rest, ref: setRef, "data-loaded": "true" },
      children
    );
  });
}
