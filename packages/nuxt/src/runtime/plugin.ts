import type { ProviderProps } from "@pontive/server";
import { createPontive, type PontiveOptions } from "@pontive/vue";
import { defineNuxtPlugin, useRequestEvent, useState } from "nuxt/app";
import { requestContext, STATE_KEY } from "../context";

/**
 * Installs `@pontive/vue` with the props the server read for this page: the
 * app's id, the SDK's route, the instance's runtime config and who is signed
 * in. They are read during the server's render and travel to the browser in
 * the page's payload, so both render the same session, with nothing secret in
 * it: the tokens stay in the server's cookie.
 */
export default defineNuxtPlugin({
  name: "pontive",
  async setup(nuxtApp) {
    const props = useState<ProviderProps | null>(STATE_KEY, () => null);
    if (import.meta.server) {
      const event = useRequestEvent();
      const context = event ? requestContext(event) : undefined;
      props.value = context ? await context.providerProps() : null;
    }
    if (!props.value) {
      console.warn(
        "@pontive/nuxt: this page has no Pontive props. The module reads them while the server renders the page: keep server rendering on for it (ssr, routeRules).",
      );
    }
    nuxtApp.vueApp.use(createPontive({ ...props.value } as PontiveOptions));
  },
});
