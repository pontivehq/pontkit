/**
 * Whether this browser is signed in, and whether that is an answer yet.
 *
 * Mirrors the shape `sb-provider` publishes on its Lit `authContext`, because it
 * is the same value — the provider hands it out as a `sb:auth-changed` DOM event
 * for hosts that cannot reach into a Lit context, and React republishes it from
 * there.
 */
export interface AuthState {
  isAuthenticated: boolean;
  /**
   * Whether `isAuthenticated` has been decided.
   *
   * On a fresh page the provider has to ask the authorization server before it
   * knows: an app using HttpOnly cookie refresh-token delivery holds nothing
   * locally, so local state says "signed out" for every user until the cookie
   * has been tried. Anything that acts on `isAuthenticated` — navigating, or
   * choosing a branch that is expensive to undo — has to wait for this rather
   * than the interim answer, or every reload treats a signed-in user as a
   * stranger.
   */
  resolved: boolean;
}
