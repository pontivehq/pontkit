import type { ProviderProps } from "@pontive/server";

/** A JSON value, which a loader sends to the browser as it is. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * `ProviderProps` as the root loader returns them (`getPontive()`): the same
 * props, with the instance's runtime config typed as the JSON it is.
 */
export type PontiveProps = Omit<ProviderProps, "runtimeConfig"> & {
  runtimeConfig?: { url: string; body: { [key: string]: JsonValue } };
};
