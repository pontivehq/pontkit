import React, {
  forwardRef,
  useEffect,
  useState,
  useRef,
  useLayoutEffect,
} from "react";
import { loadWebComponents } from "../load-web-components";
import type { ProviderProps as ReactProviderProps } from "@/types";

/**
 * useLayoutEffect on a server is a no-op React warns about on every render, and
 * the warning is correct: there is no layout to read. useEffect is the same
 * no-op without the noise. In a browser nothing changes — the layout effect is
 * what repositions the provider element before paint.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

let sdkReady = false;
let resolveSdkReady: (() => void) | null = null;

export const sdkReadyPromise = new Promise<void>((resolve) => {
  resolveSdkReady = () => {
    sdkReady = true;
    resolve();
  };
});

export function wrap<T extends HTMLElement, P = {}>(
  tagName: string,
  _defaultClass: new () => T,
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

    useIsomorphicLayoutEffect(() => {
      if (!isProvider) return;

      const container = containerRef.current;
      if (!ready || !container || providerAttached.current) return;

      const providerEl = document.createElement(tagName) as any;

      Object.keys(rest).forEach((k) => {
        try {
          providerEl[k] = rest[k];
        } catch {}
      });

      providerEl.loaded = true;
      providerEl.setAttribute?.("data-loaded", "true");

      const parent = container.parentNode;

      if (parent) {
        parent.replaceChild(providerEl, container);
        providerEl.appendChild(container);
      }

      providerAttached.current = true;
      providerElRef.current = providerEl;
      elementRef.current = providerEl;

      if (typeof ref === "function") ref(providerEl);
      else if (ref && "current" in (ref as any))
        (ref as any).current = providerEl;

      return () => {
        if (providerAttached.current) {
          try {
            const current = providerElRef.current;
            if (current?.parentNode) {
              current.parentNode.replaceChild(container, current);
            }
          } catch {}

          providerAttached.current = false;
          providerElRef.current = null;
          elementRef.current = null;
        }
      };
    }, [ready]);

    useEffect(() => {
      if (ready && elementRef.current) {
        try {
          (elementRef.current as any).loaded = true;
          elementRef.current.setAttribute?.("data-loaded", "true");
        } catch {}
      }
    }, [ready]);

    useEffect(() => {
      if (!isProvider && elementRef.current) {
        try {
          (elementRef.current as any).fallback = !!fallback;
        } catch {}
      }
    }, [ready, fallback, isProvider]);

    function setRef(el: T | null) {
      elementRef.current = el;

      if (typeof ref === "function") ref(el);
      else if (ref && "current" in (ref as any)) (ref as any).current = el;
    }

    // CDN not ready
    if (!ready) {
      if (isProvider) {
        return React.createElement(
          "div",
          { ref: containerRef, style: { display: "contents" } },
          children ?? null,
        );
      }

      return fallbackChildren ? (children ?? null) : (fallback ?? null);
    }

    // Provider
    if (isProvider) {
      return React.createElement(
        "div",
        { ref: containerRef, style: { display: "contents" } },
        children ?? null,
      );
    }

    // FINAL FIX: NO JSX HERE
    return React.createElement(
      tagName,
      {
        ...rest,
        ref: setRef,
        "data-loaded": "true",
      },
      fallback
        ? React.createElement("div", { part: "fallback" }, fallback)
        : null,
      children ?? null,
    );
  });
}
