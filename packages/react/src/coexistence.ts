import { useEffect } from "react";

/**
 * One provider per page (pontkit-core tracker W-15).
 *
 * `<Provider>` (legacy `<pont-provider>`) and `<Pont2Provider>`
 * (`<pont2-provider>`) configure the one `Auth` the bundle carries, and
 * `configure()` replaces the whole configuration: mounted together, each
 * overwrites the other's, and their widgets miss each other's flow events and
 * locale. The elements already warn about each other once the bundle has
 * loaded; this says it from React, at mount, naming the components the app
 * actually wrote.
 *
 * Counted per kind rather than flagged, so a provider that unmounts (a route
 * change) stops counting. Warns once per page load.
 */
type Kind = "legacy" | "pont2";

const mounted: Record<Kind, number> = { legacy: 0, pont2: 0 };
let warned = false;

export function useProviderPresence(kind: Kind): void {
  useEffect(() => {
    mounted[kind] += 1;

    if (!warned && mounted.legacy > 0 && mounted.pont2 > 0) {
      warned = true;
      console.warn(
        "[pontive] <Provider> (@pontive/pontkit-react) and <Pont2Provider> " +
          "(@pontive/pontkit-react/pont2) are mounted together. They share one " +
          "Auth and one configuration, so each overwrites the other's: mount " +
          "only one per page.",
      );
    }

    return () => {
      mounted[kind] -= 1;
    };
  }, [kind]);
}

/** Test seam: forget what was counted and warned. */
export function resetProviderPresence(): void {
  mounted.legacy = 0;
  mounted.pont2 = 0;
  warned = false;
}
