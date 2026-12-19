/**
 * `@pontive/nuxt`: Pontive for Nuxt 4, as one module.
 *
 * ```ts
 * // nuxt.config.ts
 * export default defineNuxtConfig({
 *   modules: ["@pontive/nuxt"],
 * });
 * ```
 *
 * The app is a confidential client: its server holds the session in a sealed
 * cookie (`@pontive/server`), and the browser holds no token. The module adds
 *
 * - the SDK's routes under `/api/auth` (sign-in, its callback, sign-out, the
 *   organization switch, the widgets' frontend API) and a server middleware
 *   that keeps each request's session fresh;
 * - `getSession(event)` and `requireSession(event)` for server routes, from
 *   `@pontive/nuxt/server`;
 * - `@pontive/vue` on the page, set up from the server's session: the
 *   components (`<PontiveProvider>`, `<SignedIn>`, `<AccountMenu>`, …) and
 *   `useAuth()`, imported automatically;
 * - `pontive-auth`, a route middleware for pages only signed-in users see.
 *
 * Configured by the `PONTIVE_*` variables (`PONTIVE_ISSUER`,
 * `PONTIVE_CLIENT_ID`, `PONTIVE_CLIENT_SECRET`, `PONTIVE_SESSION_SECRET`),
 * or Nuxt's own `NUXT_PONTIVE_*` runtime config, which wins. All of them stay
 * on the server.
 *
 * @packageDocumentation
 */
import {
  addComponent,
  addImports,
  addPlugin,
  addRouteMiddleware,
  addServerHandler,
  createResolver,
  defineNuxtModule,
} from "@nuxt/kit";

export interface ModuleOptions {
  /** Where the SDK's routes live. Default `/api/auth`; register `{basePath}/callback` on the app. */
  basePath?: string;
  /**
   * The app's own sign-in page, with `<Signin>` on it. Default: none, and
   * sign-in is Pontive's hosted page, through `{basePath}/login`.
   */
  signInPath?: string;
  /** The app's own sign-up page, with `<Signup>` on it. */
  signUpPath?: string;
  /** Where a sign-in lands when it did not start from a page. Default `/`. */
  afterSignInPath?: string;
  /** Where a sign-out lands. Default `/`. */
  afterSignOutPath?: string;
  /**
   * Your API, which sign-in asks a token for, so the session's access token
   * is addressed to it: its identifier, exactly as registered (default
   * `PONTIVE_API_IDENTIFIER`), and the scopes to ask, such as `["read"]`.
   */
  api?: { resource?: string; scopes?: string[] };
}

/** `@pontive/vue`'s components, each registered under its own name. */
export const COMPONENTS = [
  "PontiveProvider",
  "SignedIn",
  "SignedOut",
  "AuthResolved",
  "Signin",
  "Signup",
  "Invitation",
  "Consent",
  "AccountMenu",
  "OrganizationSwitcher",
  "AccountSettings",
  "MemberManagement",
  "Approvals",
  "Approval",
  "Checkout",
  "BillingPortal",
  "PricingTable",
] as const;

/** `@pontive/vue`'s composables, imported automatically. */
export const COMPOSABLES = ["useAuth", "useSession", "useSdk", "useAccountClient"] as const;

/** The route middleware for signed-in pages: `definePageMeta({ middleware: "pontive-auth" })`. */
export const AUTH_MIDDLEWARE = "pontive-auth";

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: "@pontive/nuxt",
    configKey: "pontive",
    compatibility: { nuxt: ">=4.6.0" },
  },
  defaults: {
    basePath: "/api/auth",
  },
  setup(options, nuxt) {
    const { resolve } = createResolver(import.meta.url);
    const runtimeConfig = nuxt.options.runtimeConfig as Record<string, unknown> & { public: Record<string, unknown> };
    const paths = {
      basePath: options.basePath ?? "/api/auth",
      signInPath: options.signInPath ?? "",
      signUpPath: options.signUpPath ?? "",
      afterSignInPath: options.afterSignInPath ?? "",
      afterSignOutPath: options.afterSignOutPath ?? "",
    };

    // Server only. Each key is here, empty, so NUXT_PONTIVE_* can set it at
    // runtime; left empty, @pontive/server reads its PONTIVE_* variable.
    runtimeConfig.pontive = {
      issuer: "",
      clientId: "",
      clientSecret: "",
      sessionSecret: "",
      ...paths,
      api: { resource: options.api?.resource ?? "", scopes: options.api?.scopes ?? [] },
      ...(runtimeConfig.pontive as object | undefined),
    };
    // What the route middleware needs in the browser: where to send a signed-out visitor.
    runtimeConfig.public.pontive = {
      basePath: paths.basePath,
      signInPath: paths.signInPath,
      ...(runtimeConfig.public.pontive as object | undefined),
    };

    // Built with the app, so its components share the app's Vue on the server.
    nuxt.options.build.transpile.push("@pontive/vue");

    addServerHandler({ middleware: true, handler: resolve("./runtime/server/middleware") });
    addPlugin(resolve("./runtime/plugin"));
    addRouteMiddleware({ name: AUTH_MIDDLEWARE, path: resolve("./runtime/middleware/auth") });
    addImports(COMPOSABLES.map((name) => ({ name, from: "@pontive/vue" })));
    // Below the app's own: a component of the app's with the same name wins.
    for (const name of COMPONENTS) addComponent({ name, export: name, filePath: "@pontive/vue", priority: -1 });
  },
});
