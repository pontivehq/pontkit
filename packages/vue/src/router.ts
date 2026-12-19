import { inject } from "vue";
import { PONTIVE_KEY } from "./pontive";

/** The part of Vue Router's route the guard reads. */
interface GuardedRoute {
  fullPath: string;
}

/** Where the guard sends a signed-out visitor: a route location Vue Router takes. */
export interface SigninRedirect {
  path: string;
  query: { redirect_url: string };
}

export interface RequireAuthOptions {
  /** Where a signed-out visitor goes. Default: `createPontive()`'s `signinUrl`, else `/login`. */
  redirectTo?: string;
}

/**
 * A Vue Router guard for the pages a signed-out visitor may not see:
 *
 * ```ts
 * { path: "/", component: HomeView, beforeEnter: requireAuth() }
 * ```
 *
 * or for every route that says so, `router.beforeEach(requireAuth())` with a
 * check of `to.meta`. It waits for the session, then lets a signed-in user
 * through and sends anyone else to the sign-in page with `redirect_url` set to
 * where they were going, where the provider sends them once they have signed
 * in. It returns a route location, as Vue Router 5 wants (no `next()`).
 *
 * A guard decides what the browser shows, not what the user may do: your
 * API checks the access token on every request.
 *
 * It needs nothing from Vue Router at runtime, so `@pontive/vue` does not
 * depend on it.
 */
export function requireAuth(options: RequireAuthOptions = {}) {
  return async function pontiveRequireAuth(to: GuardedRoute): Promise<true | SigninRedirect> {
    // Vue Router runs guards in the app's context, so inject() works here.
    const pontive = inject(PONTIVE_KEY, null);
    if (!pontive) {
      throw new Error(
        "requireAuth() needs Pontive: app.use(createPontive({ appId, domain })) from @pontive/vue, before app.use(router).",
      );
    }

    await pontive.whenLoaded();
    if (pontive.state.isSignedIn) return true;

    return { path: options.redirectTo ?? pontive.signinUrl, query: { redirect_url: to.fullPath } };
  };
}
