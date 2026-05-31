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

    useLayoutEffect(() => {
      if (!isProvider) return;

      const container = containerRef.current;

      if (!ready || !container || providerAttached.current) return;

      const providerEl = document.createElement(tagName) as HTMLElement & any;

      try {
        Object.keys(rest).forEach((k) => {
          try {
            providerEl[k] = rest[k];
          } catch {}
        });
      } catch {}

      try {
        providerEl.loaded = true;
        providerEl.setAttribute("data-loaded", "true");
      } catch {}

      const parent = container.parentNode;

      if (parent) {
        parent.replaceChild(providerEl, container);
        providerEl.appendChild(container);
      }

      providerAttached.current = true;
      providerElRef.current = providerEl;
      elementRef.current = providerEl as any;

      if (typeof ref === "function") {
        ref(providerEl as any);
      } else if (ref && "current" in (ref as any)) {
        (ref as any).current = providerEl;
      }

      return () => {
        if (providerAttached.current) {
          try {
            const currentProvider = providerElRef.current;

            if (currentProvider && currentProvider.parentNode) {
              currentProvider.parentNode.replaceChild(
                container,
                currentProvider,
              );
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
      if (!isProvider || !providerElRef.current) return;

      try {
        Object.keys(rest).forEach((k) => {
          try {
            (providerElRef.current as any)[k] = rest[k];
          } catch {}
        });
      } catch {}
    });

    /**
     * Pass fallback flag into web component.
     */
    useEffect(() => {
      if (!ready) return;
      if (!elementRef.current) return;
      if (isProvider) return;

      try {
        (elementRef.current as any).fallback = !!fallback;
      } catch {}
    }, [ready, fallback, isProvider]);

    function setRef(el: T | null) {
      elementRef.current = el;

      if (typeof ref === "function") {
        ref(el);
      } else if (ref && "current" in (ref as any)) {
        (ref as any).current = el;
      }
    }

    /**
     * CDN loading state.
     */
    if (!ready) {
      if (isProvider) {
        return React.createElement(
          "div",
          {
            ref: containerRef,
            style: { display: "contents" },
          },
          children ?? null,
        );
      }

      return fallbackChildren ? (children ?? null) : (fallback ?? null);
    }

    /**
     * Provider.
     */
    if (isProvider) {
      return React.createElement(
        "div",
        {
          ref: containerRef,
          style: { display: "contents" },
        },
        children ?? null,
      );
    }

    /**
     * Non-provider components.
     *
     * If fallback exists, pass it as a child.
     * sb-signin will display it until renderSpec exists.
     */
    return React.createElement(
      tagName,
      {
        ...rest,
        ref: setRef,
        "data-loaded": "true",
      },
      <>
        {fallback}
        {children}
      </>,
    );
  });
}
