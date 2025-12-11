import React, { forwardRef, useEffect, useState } from "react";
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
  type Props = P & React.RefAttributes<T> & { children?: React.ReactNode };

  return forwardRef<T, Props>((props, ref) => {
    const [ready, setReady] = useState(sdkReady);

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

    if (!ready) return null;

    return React.createElement(tagName, { ...props, ref });
  });
}
