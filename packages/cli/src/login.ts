/**
 * The signed-in path's hook. `pontive login` (the directory's device flow,
 * spec 47 §6.4) is not built yet, so there is never a stored login and
 * `pontive init` always takes the signed-out path: an unclaimed instance.
 *
 * When `pontive login` lands it stores its session where `loadLogin` reads
 * it, and `init` picks or creates a project with it and writes that
 * instance's keys instead of provisioning.
 */
export interface StoredLogin {
  /** A directory access token for the platform management API. */
  accessToken: string;
}

export async function loadLogin(_env: Record<string, string | undefined>): Promise<StoredLogin | null> {
  return null;
}
