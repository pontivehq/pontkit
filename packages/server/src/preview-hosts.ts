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

/**
 * Each builder preview preset's host patterns, as the app's
 * `builder_previews` setting names them (pontive-spec 06, *Builder
 * previews*): a `*` is exactly one DNS label. The same as identity-svc's
 * `pkg/app/builderpreview.go` and `@pontive/oidc-client`'s
 * `BUILDER_PREVIEW_PRESETS`; keep them together.
 */
export const BUILDER_PREVIEW_PRESETS: Readonly<Record<string, readonly string[]>> = {
  lovable: ["*.lovableproject.com", "*.lovable.app", "*.lovable.dev"],
  v0: ["*.vusercontent.net", "*.lite.vusercontent.net", "*.v0.app", "*.v0.dev"],
  vercel: ["*.vercel.app"],
  replit: ["*.replit.dev", "*.*.replit.dev", "*.replit.app"],
  bolt: [
    "*.bolt.host",
    "*.webcontainer-api.io",
    "*.local-credentialless.webcontainer-api.io",
    "*.local-corp.webcontainer-api.io",
  ],
  codesandbox: ["*.csb.app"],
};

/** The hosted preview callback's path on the auth domain. */
export const PREVIEW_CALLBACK_PATH = "/oauth2/preview-callback";

/** The `type` of the message the hosted preview callback posts its opener. */
export const AUTHORIZATION_RESPONSE_MESSAGE_TYPE = "pontive:authorization-response";

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The builder preview preset whose hosts `origin` is on, or `null`: an https
 * origin on the default port whose host matches one of its patterns.
 */
export function builderPreviewPreset(origin: string): string | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.origin !== origin) return null;

  const got = url.hostname.split(".");
  for (const [preset, patterns] of Object.entries(BUILDER_PREVIEW_PRESETS)) {
    for (const pattern of patterns) {
      const want = pattern.split(".");
      if (want.length === got.length && want.every((label, i) => (label === "*" ? LABEL.test(got[i]) : label === got[i]))) {
        return preset;
      }
    }
  }
  return null;
}

/**
 * The `redirect_uri` of a sign-in on the preview at `origin`: the hosted
 * preview callback on `issuer`, in exactly the spelling the auth domain
 * admits, which the token request repeats.
 */
export function previewCallbackRedirectUri(issuer: string, origin: string): string {
  return `${issuer.replace(/\/$/, "")}${PREVIEW_CALLBACK_PATH}?origin=${encodeURIComponent(origin)}`;
}
