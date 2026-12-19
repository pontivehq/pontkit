import { createServerFn } from "@tanstack/react-start";
import type { ProviderProps } from "@pontive/server";
import { requestContext } from "./server/context";

/** A JSON value, which Start can send from a server function as it is. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * `ProviderProps` as a server function returns it: the same props, with the
 * instance's runtime config typed as the JSON it is.
 */
export type PontiveProps = Omit<ProviderProps, "runtimeConfig"> & {
  runtimeConfig?: { url: string; body: { [key: string]: JsonValue } };
};

/**
 * `<PontiveProvider>`'s props for this request, with who is signed in
 * (`session`: the user and organization, never a token), read on the server
 * from what `pontiveMiddleware()` resolved. Load it in the root route, so
 * every route's context has it and the page renders signed in or out on the
 * server and in the browser alike:
 *
 * ```tsx
 * export const Route = createRootRoute({
 *   beforeLoad: async () => ({ pontive: await getPontive() }),
 *   component: () => (
 *     <PontiveProvider {...Route.useRouteContext().pontive}>
 *       <Outlet />
 *     </PontiveProvider>
 *   ),
 * })
 * ```
 */
export const getPontive = createServerFn({ method: "GET" }).handler(
  async (): Promise<PontiveProps> => (await requestContext().providerProps()) as PontiveProps,
);
