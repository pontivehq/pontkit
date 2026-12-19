import type { ProviderProps } from "@pontive/server";
import { defineNuxtRouteMiddleware, navigateTo, useRuntimeConfig, useState } from "nuxt/app";
import { STATE_KEY } from "../../context";

/** `runtimeConfig.public.pontive`, as the module writes it. */
interface PublicPontiveConfig {
  basePath?: string;
  signInPath?: string;
}

/**
 * `pontive-auth`: a page for signed-in users only. A signed-out visitor goes
 * to the app's own sign-in page (the module's `signInPath`), else to Pontive's
 * hosted one, and comes back to the page after signing in.
 *
 * ```vue
 * <script setup lang="ts">
 * definePageMeta({ middleware: "pontive-auth" });
 * </script>
 * ```
 */
export default defineNuxtRouteMiddleware((to) => {
  if (useState<ProviderProps | null>(STATE_KEY).value?.session) return;

  const config = (useRuntimeConfig().public as { pontive?: PublicPontiveConfig }).pontive ?? {};
  if (config.signInPath) return navigateTo({ path: config.signInPath, query: { redirect_url: to.fullPath } });
  const login = `${config.basePath || "/api/auth"}/login?returnTo=${encodeURIComponent(to.fullPath)}`;
  return navigateTo(login, { external: true });
});
