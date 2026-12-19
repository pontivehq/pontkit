import { defineComponent, getCurrentInstance, h, onBeforeUnmount, onMounted, shallowRef, type SlotsType, type VNode } from "vue";
import { ProviderElement, type PontProviderElement } from "./elements.generated";
import { usePontive } from "./pontive";
import type { AppSdkConfig, AuthState, SessionChange } from "./types";

/** The part of Vue Router the provider uses: present when the app installed it. */
interface AppRouter {
  push(to: string): Promise<unknown>;
}

/** `{ url }` of `pont-redirect`, the provider's post-sign-in navigation. */
interface RedirectDetail {
  url: string;
}

/** A same-origin URL as the path Vue Router takes, or null for another origin. */
function routerPath(url: string): string | null {
  try {
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) return null;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

/**
 * `<PontiveProvider>`: `<pont-provider>` for Vue, once, at the root of the app.
 *
 * ```vue
 * <template>
 *   <PontiveProvider>
 *     <RouterView />
 *   </PontiveProvider>
 * </template>
 * ```
 *
 * It renders the element with `createPontive()`'s options (any attribute
 * given here wins, as an override) and the SDK, which core never imports
 * itself (pontkit-core docs/kit/provider.md), and turns the element's
 * `pont-auth-changed` and `pont-session-changed` into the state `useAuth()`,
 * the controls and `requireAuth()` read.
 *
 * With Vue Router installed, the provider's navigations are the router's: a
 * signed-in user sent on from the sign-in page, and the switch between the
 * sign-in and sign-up pages, are route changes, not page loads.
 *
 * Keep `<RouterView />` inside it, never the other way round: `requireAuth()`
 * waits for the session, which only a mounted provider resolves.
 */
export const PontiveProvider = defineComponent({
  name: "PontiveProvider",
  inheritAttrs: false,
  slots: Object as SlotsType<{ default?: () => VNode[] }>,
  setup(_props, { attrs, slots }) {
    const pontive = usePontive("<PontiveProvider>");
    const instance = getCurrentInstance();
    const elementRef = shallowRef<{ element: PontProviderElement | null } | null>(null);
    let cancelled = false;

    const router = (): AppRouter | undefined =>
      instance?.appContext.config.globalProperties.$router as AppRouter | undefined;

    function own(name: string, event: Event): void {
      const listener = (attrs as Record<string, unknown>)[name];
      if (typeof listener === "function") (listener as (event: Event) => void)(event);
    }

    function onAuthChanged(event: Event): void {
      const detail = (event as CustomEvent<AuthState>).detail;
      if (detail) pontive.setAuth(detail);
      own("onAuthChanged", event);
    }

    function onSessionChanged(event: Event): void {
      const detail = (event as CustomEvent<SessionChange>).detail;
      if (detail) pontive.setSession(detail);
      own("onSessionChanged", event);
    }

    function onRedirect(event: Event): void {
      own("onRedirect", event);
      if (event.defaultPrevented) return;
      const app = router();
      const path = app ? routerPath((event as CustomEvent<RedirectDetail>).detail?.url ?? "") : null;
      if (!app || path === null) return;
      event.preventDefault();
      void app.push(path);
    }

    /**
     * The element's own `auth`, read as a seed: the provider may have resolved
     * before these listeners were attached (a provider mounted into a running
     * app), and before the upgrade there is nothing to read.
     */
    function seed(): void {
      if (cancelled) return;
      const auth = (pontive.element.value as unknown as { auth?: AuthState } | null)?.auth;
      if (auth) pontive.setAuth(auth);
    }

    // Built once: a new object each render would reconfigure the element.
    const { sdk: _sdk, config: ownConfig, ...options } = pontive.options;
    const app = router();
    // The app's router switches between the sign-in and sign-up pages
    // (`@pontive/oidc-client` 1.13.0+), unless the app gave its own.
    const config: AppSdkConfig | undefined =
      app && !ownConfig?.navigate ? { ...ownConfig, navigate: (path: string) => void app.push(path) } : ownConfig;

    onMounted(() => {
      pontive.setElement(elementRef.value?.element ?? null);
      seed();
      void customElements.whenDefined("pont-provider").then(seed);
    });

    onBeforeUnmount(() => {
      cancelled = true;
      pontive.setElement(null);
    });

    return () =>
      h(
        ProviderElement,
        {
          ...options,
          signinUrl: pontive.signinUrl,
          signupUrl: pontive.signupUrl,
          ...(config ? { config } : {}),
          ...attrs,
          sdk: pontive.sdk,
          ref: elementRef,
          onAuthChanged,
          onSessionChanged,
          onRedirect,
        },
        slots,
      );
  },
});
