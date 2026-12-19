import { defineComponent, type SlotsType, type VNode } from "vue";
import { usePontive } from "./pontive";

type ControlSlots = SlotsType<{ default?: () => VNode[]; fallback?: () => VNode[] }>;

/**
 * The control components, over the session `<PontiveProvider>` keeps. Vue
 * components rather than `<pont-signed-in>` / `<pont-signed-out>`, which
 * detach their children: nodes Vue must keep owning (pontkit-core
 * docs/kit/provider.md: framework hosts branch on `pont-auth-changed`).
 *
 * Each takes a `fallback` slot, shown until the session is known.
 */
function control(name: string, show: (isSignedIn: boolean) => boolean) {
  return defineComponent({
    name,
    slots: Object as ControlSlots,
    setup(_props, { slots }) {
      const { state } = usePontive(`<${name}>`);
      return () => {
        if (!state.isLoaded) return slots.fallback?.() ?? null;
        return show(state.isSignedIn) ? (slots.default?.() ?? null) : null;
      };
    },
  });
}

/** Its content for a signed-in user. */
export const SignedIn = control("SignedIn", (isSignedIn) => isSignedIn);

/** Its content for everyone else, once the session is known. */
export const SignedOut = control("SignedOut", (isSignedIn) => !isSignedIn);

/** Its content once the session is known, whoever is signed in. */
export const AuthResolved = control("AuthResolved", () => true);
