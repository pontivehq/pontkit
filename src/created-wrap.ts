import React, { forwardRef, useEffect, useState } from "react";
import { loadWebComponents } from "./load-web-components";

let sdkReady = false;
let resolveSdkReady: (() => void) | null = null;
const sdkReadyPromise = new Promise<void>((resolve) => {
  resolveSdkReady = () => {
    sdkReady = true;
    resolve();
  };
});

export function wrap<T extends HTMLElement>(
  tagName: string,
  _defaultClass: new () => T
) {
  return forwardRef<T, React.HTMLAttributes<T>>((props, ref) => {
    const [ready, setReady] = useState(sdkReady);

    const isProvider = tagName === "sb-provider";

    useEffect(() => {
      if (isProvider) {
        if (!sdkReady) {
          loadWebComponents()
            .then(async () => {
              // ensure provider custom element is defined
              if (!customElements.get("sb-provider")) {
                await customElements.whenDefined("sb-provider");
              }

              resolveSdkReady?.(); // Unblock all children
              setReady(true);
            })
            .catch(console.error);
        } else {
          setReady(true);
        }
        return;
      }

      // All other components wait for provider
      if (!sdkReady) {
        sdkReadyPromise.then(() => {
          // ensure each tag is defined
          customElements.whenDefined(tagName).then(() => {
            setReady(true);
          });
        });
      } else {
        setReady(true);
      }
    }, []);

    if (!ready) return null;

    return React.createElement(tagName, { ...props, ref });
  });
}
