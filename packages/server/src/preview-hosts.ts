/**
 * App builders' preview hosts (pontive-spec 06, *SDK in builder previews*):
 * Lovable, v0, Replit, Bolt and CodeSandbox show an app's preview inside an
 * iframe on their own site, so a page served on one of these is assumed to be
 * framed. The same list as `@pontive/oidc-client`'s
 * `BUILDER_PREVIEW_HOST_SUFFIXES`; keep them together.
 */
export const BUILDER_PREVIEW_HOST_SUFFIXES: readonly string[] = [
  "lovable.app",
  "lovableproject.com",
  "lovable.dev",
  "vusercontent.net",
  "v0.dev",
  "v0.app",
  "webcontainer-api.io",
  "webcontainer.io",
  "replit.dev",
  "replit.app",
  "lp.dev",
  "bolt.host",
  "csb.app",
];

/** Whether `hostname` is a builder preview host or below one. */
export function isBuilderPreviewHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return BUILDER_PREVIEW_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
