import { Pontive, PontiveAPIError } from "@pontive/server/management";
import type { AppType } from "../api";
import type { Context } from "../command";
import { CliError } from "../errors";

/**
 * What init makes on an instance with its secret key, through the management
 * API: the API a guide signs in for or protects (pontive-spec 61 §7.1, the
 * one the dashboard's quick start makes), and the app of a folder that joins
 * another folder's instance (D11).
 */

/** `api://acme` for Acme: lowercase letters, digits and hyphens, as the dashboard makes it. */
export function identifierFromName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  return `api://${slug || "my-app"}`;
}

/** The API's own name: the project's, without a trailing "Api" (`acme-api` is Acme's API). */
export function apiBaseName(projectName: string): string {
  const base = projectName.replace(/\s+api$/i, "").trim();
  return base === "" ? projectName : base;
}

function management(ctx: Context, secretKey: string): Pontive {
  return new Pontive({ secretKey, fetch: ctx.fetch, env: ctx.env });
}

/** A refusal in the API's own words; never a request or response body beyond them. */
function refusal(error: unknown, doing: string): CliError {
  if (!(error instanceof PontiveAPIError)) return new CliError("api_error", `Couldn't ${doing}: ${error instanceof Error ? error.message : String(error)}`);
  const message = (error.body as { error?: { message?: unknown } } | undefined)?.error?.message;
  return new CliError(error.code ?? `http_${error.status}`, `Couldn't ${doing}: ${typeof message === "string" && message ? message : `HTTP ${error.status}`}`);
}

export interface EnsuredApi {
  identifier: string;
  /** Made now, rather than found on the instance. */
  created: boolean;
}

/**
 * The quick start's API: *{name} API*, `read` and `write`, every app of the
 * instance allowed it without a grant. When the instance has one with the
 * identifier already (an earlier init, or the dashboard), that one.
 */
export async function ensureApi(ctx: Context, secretKey: string, name: string, identifier: string): Promise<EnsuredApi> {
  const pontive = management(ctx, secretKey);
  try {
    await pontive.apis.create({
      name: `${name} API`,
      identifier,
      scopes: [
        { key: "read", description: `Read ${name} data`, origin: "manual", tools: [] },
        { key: "write", description: `Change ${name} data`, origin: "manual", tools: [] },
      ],
      client_access: "all",
    });
    return { identifier, created: true };
  } catch (error) {
    if (!(error instanceof PontiveAPIError) || error.code !== "api_identifier_taken") throw refusal(error, `register the API ${identifier}`);
  }

  try {
    for await (const api of await pontive.apis.list({ exclude_system: true, limit: 100 })) {
      if (api.identifier === identifier) return { identifier, created: false };
    }
  } catch (error) {
    throw refusal(error, `find the API ${identifier}`);
  }
  throw new CliError("api_identifier_taken", `The instance has an API ${identifier} that its secret key can't read.`);
}

export interface CreatedApp {
  appId: string;
  /** A web app's first client secret: shown nowhere, written to .env.local only. */
  clientSecret?: string;
}

/** A guide's app on the instance, as the dashboard's quick start makes it: oauth, loopback redirects without a port. */
export async function createApp(
  ctx: Context,
  secretKey: string,
  app: { name: string; type: AppType; redirectUris: string[]; postLogoutUris: string[] },
): Promise<CreatedApp> {
  const pontive = management(ctx, secretKey);
  let appId: string;
  try {
    const created = await pontive.apps.create({
      name: app.name,
      type: app.type,
      mode: "oauth",
      redirect_uris: app.redirectUris,
      post_logout_redirect_uris: app.postLogoutUris,
    });
    if (!created.id) throw new CliError("invalid_response", "Pontive answered the new app without its id.");
    appId = created.id;
  } catch (error) {
    throw error instanceof CliError ? error : refusal(error, `create the app ${app.name}`);
  }
  if (app.type !== "web") return { appId };

  try {
    const secret = await pontive.apps.createClientSecret(appId, { label: "pontive init" });
    if (!secret.secret) throw new CliError("invalid_response", "Pontive answered the client secret without its value.");
    return { appId, clientSecret: secret.secret };
  } catch (error) {
    const cause = error instanceof CliError ? error : refusal(error, "mint the app's client secret");
    throw new CliError(cause.code, `${cause.message} The app ${appId} was created: make its client secret in the dashboard, then set PONTIVE_CLIENT_SECRET.`);
  }
}
