import type { Plugin, ProxyOptions, UserConfig } from "vite";
import { DEFAULT_BASE_PATH, normaliseBasePath } from "./proxy/target";
import { viteAuthProxy } from "./proxy/vite";

/**
 * `pontive()`, the Vite plugin for an app on the browser SDK (React, Vue or
 * plain JS on Vite), from `@pontive/pontkit-loader/vite`:
 *
 * ```ts
 * // vite.config.ts
 * import { pontive } from "@pontive/pontkit-loader/vite";
 *
 * export default defineConfig({ plugins: [react(), pontive()] });
 * ```
 *
 * It reads `PONTIVE_ISSUER` and `PONTIVE_CLIENT_ID` from the env files Vite
 * reads (`.env.local`, which `npx pontive init` writes) and:
 *
 * - proxies the auth proxy's path (`/__pontive`) to the issuer in `vite` and
 *   `vite preview`, with the prefixes the SDK needs and `changeOrigin`
 *   (`viteAuthProxy`), so the provider's `domain` is `/__pontive` and the
 *   auth server's cookies are first-party on the dev origin;
 * - gives the browser the client id as `import.meta.env.PONTIVE_CLIENT_ID`,
 *   and, when it is set, the identifier of the app's API as
 *   `import.meta.env.PONTIVE_API_IDENTIFIER` (the PontiveProvider's `api`), and
 *   nothing else: not the issuer, and never a secret. The `PONTIVE_` prefix
 *   is not exposed as Vite's `VITE_` one is.
 *
 * The proxy is the dev server's. In production, proxy the same path on the
 * app's host (docs/auth-proxy.md).
 */
export interface PontiveViteOptions {
  /** Where the auth proxy is mounted, the provider's `domain`. Default `/__pontive`. */
  basePath?: string;
}

/** The variables the plugin reads, under Vite's env rules (mode files, `.env.local`, then the process). */
type PontiveEnv = Partial<Record<"PONTIVE_ISSUER" | "PONTIVE_CLIENT_ID" | "PONTIVE_API_IDENTIFIER", string>>;

export function pontive(options: PontiveViteOptions = {}): Plugin {
  const basePath = normaliseBasePath(options.basePath ?? DEFAULT_BASE_PATH);
  let missing: string[] = [];

  return {
    name: "pontive",
    async config(config, { mode }) {
      // The app's own Vite, at the moment it reads its config: this package
      // imports none, so a Vite app pays nothing for it at runtime.
      const { loadEnv } = await import("vite");
      const dir = envDir(config);
      const env = (dir === false ? pontiveVariables() : loadEnv(mode, dir, "PONTIVE_")) as PontiveEnv;

      const issuer = env.PONTIVE_ISSUER?.trim();
      const clientId = env.PONTIVE_CLIENT_ID?.trim() ?? "";
      // Public, as the client id is: every token for the API names it as its audience.
      const apiIdentifier = env.PONTIVE_API_IDENTIFIER?.trim();
      missing = [!issuer && "PONTIVE_ISSUER", !clientId && "PONTIVE_CLIENT_ID"].filter((name): name is string => !!name);

      const proxy: Record<string, ProxyOptions> | undefined = issuer
        ? (viteAuthProxy({ authHost: issuer, basePath }) as Record<string, ProxyOptions>)
        : undefined;

      return {
        ...(proxy ? { server: { proxy }, preview: { proxy } } : {}),
        define: {
          "import.meta.env.PONTIVE_CLIENT_ID": JSON.stringify(clientId),
          ...(apiIdentifier ? { "import.meta.env.PONTIVE_API_IDENTIFIER": JSON.stringify(apiIdentifier) } : {}),
        },
      } satisfies UserConfig;
    },
    configResolved(resolved) {
      if (missing.length > 0) {
        resolved.logger.warn(`[pontive] ${missing.join(" and ")} not set: run \`npx pontive@latest init\`, or add them to .env.local.`);
      }
    },
  };
}

/** The process's PONTIVE_* variables, for an app that turned env files off (`envDir: false`). */
function pontiveVariables(): PontiveEnv {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  return {
    PONTIVE_ISSUER: env.PONTIVE_ISSUER,
    PONTIVE_CLIENT_ID: env.PONTIVE_CLIENT_ID,
    PONTIVE_API_IDENTIFIER: env.PONTIVE_API_IDENTIFIER,
  };
}

/** Where Vite reads env files: `envDir` from the project root, the root itself by default; false for none. */
function envDir(config: UserConfig): string | false {
  const proc = (globalThis as { process?: { cwd(): string } }).process;
  const root = config.root ?? proc?.cwd() ?? ".";
  const dir = (config as { envDir?: string | false }).envDir;
  if (dir === false) return false;
  if (typeof dir !== "string") return root;
  return /^([a-zA-Z]:)?[\\/]/.test(dir) ? dir : `${root.replace(/[\\/]+$/, "")}/${dir}`;
}
