import * as React from "react";
import { createElement, Suspense, useEffect, useState, type ReactNode } from "react";
import { preloadKit, type PontiveProviderProps as ReactProviderProps } from "@pontive/react";
import type { ProviderProps as ServerProviderProps } from "@pontive/server";
import { PontiveProvider } from "./provider";

/**
 * The provider's props as the server reads them for a request: the app id and
 * the SDK's route, and in server mode who is signed in, the instance's
 * runtime config, the claim route in keyless mode (`providerProps()`).
 */
export type StreamedProviderProps = ServerProviderProps;

/** The props `pontive.Provider` passes on from the layout: the app's own, none of them the server's. */
export interface ServerPropsProviderProps
  extends Omit<ReactProviderProps, keyof ServerProviderProps | "children" | "propsPending"> {
  /** `providerProps()`, read for this request; not awaited by the layout. */
  serverProps: Promise<StreamedProviderProps>;
  children?: ReactNode;
}

/**
 * The client half of `pontive.Provider` (`@pontive/nextjs/server`), which
 * renders it; an app renders `pontive.Provider`, never this.
 *
 * The server's props come as a promise, so the provider and the page under it
 * render at once and the root layout stays in the static shell (Cache
 * Components): reading them waits for the request, which only a `<Suspense>`
 * boundary may do, and the one here holds nothing but that read. Until they
 * come, the provider holds the kit (`propsPending`): no element is defined, so
 * none acts on props it does not have yet, and `<SignedIn>` and `<SignedOut>`
 * render neither side rather than the signed-out one first. Then the kit
 * loads with the runtime config the server read, whose files the server named
 * in the page as soon as it had them (pontive-spec 52 §14.5).
 *
 * A refresh (`router.refresh()`, a Server Action) renders the layout again,
 * and the props it reads replace these: a session changed on the server
 * reaches the widgets.
 */
export function ServerPropsProvider({ serverProps, children, ...own }: ServerPropsProviderProps) {
  const [props, setProps] = useState<StreamedProviderProps | null>(null);

  return createElement(
    PontiveProvider,
    // The app's own props win; until the server's come, only they are known.
    { ...(props ?? {}), ...own, propsPending: props === null } as ReactProviderProps,
    children,
    createElement(
      Suspense,
      { fallback: null },
      createElement(ServerProps, { promise: serverProps, theme: own.theme, onProps: setProps }),
    ),
  );
}

interface ServerPropsProps {
  promise: Promise<StreamedProviderProps>;
  theme: string | undefined;
  onProps: (props: StreamedProviderProps) => void;
}

/**
 * Reads the server's props, and so suspends until they come: on the server,
 * names the kit's files in the page as they arrive; in the browser, hands
 * them to the provider.
 */
function ServerProps({ promise, theme, onProps }: ServerPropsProps): ReactNode {
  // Through the namespace: `use` is React 19's, and this module is also
  // imported by Pages Router apps on React 18, which never render this.
  const props = (React as unknown as { use: <T>(p: Promise<T>) => T }).use(promise);
  preloadKit(props.runtimeConfig, props.domain, theme);
  useEffect(() => onProps(props), [props, onProps]);
  return null;
}
