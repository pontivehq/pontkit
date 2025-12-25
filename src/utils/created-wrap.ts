import React, { forwardRef, useEffect, useState, useRef } from "react";
import { loadWebComponents } from "../load-web-components";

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
    React.RefAttributes<T> & {
      children?: React.ReactNode;
      fallback?: React.ReactNode | null;
      fallbackChildren?: boolean;
    };

  return forwardRef<T, Props>((props, ref) => {
    const [ready, setReady] = useState(sdkReady);
    const elementRef = useRef<T | null>(null);

    const isProvider = tagName === "sb-provider";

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

    const {
      fallback,
      children,
      fallbackChildren = false,
      ...rest
    } = props as any;

    function setRef(el: T | null) {
      elementRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref && "current" in (ref as any)) (ref as any).current = el;
    }

    if (!ready) {
      if (isProvider) {
        console.log("Provider not ready yet:", tagName);
        // For the provider, render the `fallback` and render children directly while
        // we wait for the CDN and provider initialization. Do NOT mount the
        // `<sb-provider>` element yet, because mounting it early can cause child
        // custom elements to be upgraded before the provider calls
        // `Auth.configure()` and lead to runtime errors like the one reported.
        if (fallbackChildren) {
          return React.createElement(React.Fragment, null, children ?? null);
        }
        return React.createElement(
          React.Fragment,
          null,
          fallback ?? null,
          children ?? null
        );
      }

      return fallbackChildren ? children ?? null : fallback ?? null;
    }

    // Do not pass `fallback` downstream to the custom element
    return React.createElement(
      tagName,
      { ...rest, ref: setRef, "data-loaded": "true" },
      children
    );
  });
}
