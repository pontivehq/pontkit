/**
 * The page a failed sign-in lands on when the app has no sign-in page of its
 * own: it signed in on the hosted page and named no `signInPath`. Without it
 * the failure would land on `/login`, which such an app does not have.
 *
 * It says what to do, chosen by the error's code, and shows the code; it
 * never shows the authorization server's description, since anyone can put
 * text in a callback URL. The SDK logs the description instead, for the
 * developer. The same page, word for word, is pontive-python's and
 * pontive-go's.
 */

/** The SDK's route for the page, under `basePath`: `/api/auth/error?error=<code>&returnTo=<path>`. */
export const SIGN_IN_ERROR_ROUTE = "error";

const SIGN_IN_AGAIN = "Sign in again to continue.";
const UNAVAILABLE = "Sign-in is unavailable right now. Try again in a few minutes.";
const NOT_FINISHED = "Something went wrong while finishing your sign-in. Try again.";

const MESSAGES: Record<string, string> = {
  access_denied: "Access wasn't granted. Try again, or contact support if it keeps happening.",
  login_required: SIGN_IN_AGAIN,
  interaction_required: SIGN_IN_AGAIN,
  consent_required: SIGN_IN_AGAIN,
  account_selection_required: SIGN_IN_AGAIN,
  invalid_state: "The sign-in expired or was started in another tab. Try again.",
  server_error: UNAVAILABLE,
  temporarily_unavailable: UNAVAILABLE,
  exchange_failed: NOT_FINISHED,
  invalid_issuer: NOT_FINISHED,
};

/** Anything else, a misconfigured app's `invalid_scope` or `unauthorized_client` among them. */
const OTHERWISE = "This app can't sign you in right now. Contact support.";

/** The code as the page shows it: an OAuth error code's characters only. */
export function signInErrorCode(code: string | null): string {
  return code && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : "unknown";
}

/** The page for `code`, its Try again going to `loginUrl` (the SDK's login route). */
export function signInErrorPage(code: string | null, loginUrl: string): Response {
  const shown = signInErrorCode(code);
  const message = MESSAGES[shown] ?? OTHERWISE;
  const body =
    `<!doctype html><html lang="en"><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">` +
    `<title>We couldn't sign you in</title>` +
    `<style>:root{color-scheme:light dark}body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center}` +
    `main{max-width:26rem;padding:2rem 1.5rem}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0 0 1.25rem;line-height:1.5}` +
    `a{display:inline-block;padding:.5rem 1rem;border-radius:.375rem;background:#18181b;color:#fff;text-decoration:none}` +
    `@media (prefers-color-scheme:dark){a{background:#fafafa;color:#18181b}}small{display:block;opacity:.6}</style>` +
    `<main><h1>We couldn't sign you in</h1><p>${message}</p><p><a href="${escapeHtml(loginUrl)}">Try again</a></p>` +
    `<small>Error code: ${shown}</small></main></html>`;

  return new Response(body, {
    status: 400,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
