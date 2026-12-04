import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppType } from "../api";
import { installCommand, type Project } from "./detect";

/**
 * What `pontive init` writes for each framework, following pontkit's own docs
 * (docs/server-sessions.md, docs/auth-proxy.md). It only ever creates files;
 * a file that already exists is left alone and reported, with what to add to
 * it by hand.
 */

export interface ScaffoldFile {
  /** Relative to the project. */
  path: string;
  contents: string;
  /** Not written when any of these exists (e.g. a middleware.ts beside a proxy.ts). */
  unlessExists?: string[];
  /** What to do by hand when it is not written. */
  manual?: string;
}

export interface ScaffoldPlan {
  /** The pontkit packages to install. */
  packages: string[];
  /** The app Pontive creates for it (spec 47 §5.1). */
  appType: AppType;
  /** Sent on provisioning; omitted for the server's own loopback defaults. */
  redirectUris?: string[];
  files: ScaffoldFile[];
  /** What is left for the developer, one line each. */
  nextSteps: string[];
}

const HEADER = "Written by `pontive init`. The values come from .env.local, the PONTIVE_* variables.";

function nextjs(project: Project): ScaffoldPlan {
  const ts = project.typescript;
  const ext = ts ? "ts" : "js";
  const base = project.srcDir ? "src/" : "";
  const proxyFile = (project.nextMajor ?? 0) >= 16;
  const middlewareName = proxyFile ? "proxy" : "middleware";
  const middlewarePath = `${base}${middlewareName}.${ext}`;

  const lib = `import { pontiveAuth } from "@pontive/nextjs/server";

// Written by \`pontive init\`. Configured from .env.local, the PONTIVE_*
// variables: PONTIVE_ISSUER, PONTIVE_CLIENT_ID, PONTIVE_CLIENT_SECRET and
// PONTIVE_SESSION_SECRET. Anything passed here wins over them.
export const pontive = pontiveAuth();
`;

  const provider = `"use client";

// Written by \`pontive init\`. The browser gets the app's id from the server,
// never from a public variable: render it in app/layout with
// <PontiveProvider {...await pontive.providerProps()}>{children}</PontiveProvider>
${ts ? 'import type { ReactNode } from "react";\nimport { Provider, type ProviderProps } from "@pontive/nextjs";' : 'import { Provider } from "@pontive/nextjs";'}

export function PontiveProvider({ children, ...props }${ts ? ': Pick<ProviderProps, "appId" | "domain" | "claimUrl"> & { children: ReactNode }' : ""}) {
  return <Provider {...props}>{children}</Provider>;
}
`;

  const route = `// Pontive's sign-in routes: /api/auth/login, /api/auth/callback, /api/auth/logout.
import { pontive } from "../../../../lib/pontive";

export const { GET, POST } = pontive.handlers;
`;

  const middleware = `${ts ? 'import type { NextRequest } from "next/server";\n' : ""}import { pontive } from "./lib/pontive";

// Keeps the Pontive session current before anything renders. Read it anywhere
// on the server with \`await pontive.auth()\`.
export function ${middlewareName}(req${ts ? ": NextRequest" : ""}) {
  return pontive.middleware(req);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
`;

  const otherMiddleware = ["middleware", "proxy"].flatMap((n) => [`${base}${n}.ts`, `${base}${n}.js`]);

  return {
    packages: ["@pontive/nextjs"],
    appType: "web",
    files: [
      { path: `${base}lib/pontive.${ext}`, contents: lib },
      { path: `${base}app/api/auth/[...pontive]/route.${ext}`, contents: route },
      { path: `${base}app/pontive-provider.${ts ? "tsx" : "jsx"}`, contents: provider },
      {
        path: middlewarePath,
        contents: middleware,
        unlessExists: otherMiddleware,
        manual: `Your ${middlewareName} file already exists: return pontive.middleware(req) from it (import { pontive } from "./lib/pontive").`,
      },
    ],
    nextSteps: [
      `In ${base}app/layout, make RootLayout async and wrap {children} in <PontiveProvider {...await pontive.providerProps()}>, importing PontiveProvider from "./pontive-provider" and pontive from "../lib/pontive".`,
      "Sign in at /api/auth/login and out at /api/auth/logout.",
      "Read the session on the server with await pontive.auth().",
    ],
  };
}

function viteReact(project: Project): ScaffoldPlan {
  const ts = project.typescript;
  const base = project.srcDir ? "src/" : "";

  const provider = `${ts ? 'import type { ReactNode } from "react";\n' : ""}import { Provider } from "@pontive/react";

// ${HEADER}
// The browser reaches the auth server through the dev server's /__pontive
// proxy (vite.pontive.${ts ? "ts" : "js"}). Wrap the app: <PontiveProvider><App /></PontiveProvider>
export function PontiveProvider({ children }${ts ? ": { children: ReactNode }" : ""}) {
  return (
    <Provider domain="/__pontive" appId={import.meta.env.PONTIVE_CLIENT_ID}>
      {children}
    </Provider>
  );
}
`;

  const plugin = `import { loadEnv${ts ? ", type Plugin" : ""} } from "vite";
import { viteAuthProxy } from "@pontive/pontkit-loader/proxy";

// ${HEADER}
// Add it to vite.config: plugins: [react(), pontive()]. It proxies /__pontive
// to the instance's auth server and gives the browser the app's client id,
// and no other variable, from .env.local. In production, proxy /__pontive on
// your host instead (pontkit docs/auth-proxy.md).
export function pontive()${ts ? ": Plugin" : ""} {
  return {
    name: "pontive",
    config(config, { mode }) {
      // Read here, on the dev server, and never handed to the browser: only
      // the client id is, through define. PONTIVE_ is not an envPrefix.
      const envDir = typeof config.envDir === "string" ? config.envDir : (config.root ?? process.cwd());
      const env = loadEnv(mode, envDir, "PONTIVE_");
      return {
        ...(env.PONTIVE_ISSUER ? { server: { proxy: viteAuthProxy({ authHost: env.PONTIVE_ISSUER }) } } : {}),
        define: { "import.meta.env.PONTIVE_CLIENT_ID": JSON.stringify(env.PONTIVE_CLIENT_ID ?? "") },
      };
    },
  };
}
`;

  return {
    packages: ["@pontive/react", "@pontive/pontkit-loader"],
    appType: "spa",
    redirectUris: ["http://localhost/", "http://127.0.0.1/"],
    files: [
      { path: `${base}pontive.${ts ? "tsx" : "jsx"}`, contents: provider },
      { path: `vite.pontive.${ts ? "ts" : "js"}`, contents: plugin },
    ],
    nextSteps: [
      'Add the plugin to vite.config: import { pontive } from "./vite.pontive"; plugins: [react(), pontive()].',
      `Wrap the app in <PontiveProvider> from ./${base}pontive in your entry file.`,
    ],
  };
}

/** The Node module both Express and plain Node get: the session, its routes and an http adapter. */
function nodeModule(ts: boolean, esm: boolean): string {
  const t = (typed: string, plain = "") => (ts ? typed : plain);
  const exp = esm ? "export " : "";

  const imports = esm
    ? `import { createServerAuth${t(", type Session")} } from "@pontive/server";\n${t('import type { IncomingMessage, ServerResponse } from "node:http";\n')}`
    : `const { createServerAuth } = require("@pontive/server");\n`;

  const body = `${imports}
// ${HEADER}
// Node 20.12 and later load .env.local here; earlier, start with
// node --env-file=.env.local.
try {
  ${t("(process as unknown as { loadEnvFile?: (path: string) => void })", "process")}.loadEnvFile?.(".env.local");
} catch {
  // No .env.local: the variables come from the environment.
}

// Configured from the PONTIVE_* variables; anything passed here wins over them.
${exp}const pontive = createServerAuth();
${t("\ntype Next = (error?: unknown) => void;\n")}
function toRequest(req${t(": IncomingMessage")})${t(": Request")} {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, v);
  }
  return new Request(new URL(req.url ?? "/", \`http://\${req.headers.host ?? "localhost"}\`), { method: req.method, headers });
}

async function send(res${t(": ServerResponse")}, response${t(": Response")})${t(": Promise<void>")} {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** Answers Pontive's sign-in routes: /api/auth/login, /api/auth/callback, /api/auth/logout. True when it did. */
${exp}async function handlePontive(req${t(": IncomingMessage")}, res${t(": ServerResponse")})${t(": Promise<boolean>")} {
  const response = await pontive.handle(toRequest(req));
  if (!response) return false;
  await send(res, response);
  return true;
}

/** Express: app.use(pontiveRoutes) serves the sign-in routes. */
${exp}function pontiveRoutes(req${t(": IncomingMessage")}, res${t(": ServerResponse")}, next${t(": Next")})${t(": void")} {
  handlePontive(req, res).then((handled) => {
    if (!handled) next();
  }, next);
}

/** Express: app.use(pontiveSession) refreshes the session ahead of your routes and sets req.pontiveSession (null when signed out). */
${exp}function pontiveSession(req${t(": IncomingMessage & { pontiveSession?: Session | null }")}, res${t(": ServerResponse")}, next${t(": Next")})${t(": void")} {
  pontive.refresh(toRequest(req)).then((outcome) => {
    for (const cookie of outcome.setCookies) res.appendHeader("set-cookie", cookie);
    req.headers.cookie = outcome.cookieHeader;
    req.pontiveSession = outcome.session;
    next();
  }, next);
}
${esm ? "" : "\nmodule.exports = { pontive, handlePontive, pontiveRoutes, pontiveSession };\n"}`;

  return body;
}

function node(project: Project, express: boolean): ScaffoldPlan {
  const ts = project.typescript;
  const esm = ts || project.esm;
  const base = project.srcDir ? "src/" : "";
  const path = `${base}pontive.${ts ? "ts" : "js"}`;
  const importLine = esm
    ? `import { ${express ? "pontiveRoutes, pontiveSession" : "handlePontive, pontive"} } from "./pontive${ts ? "" : ".js"}"`
    : `const { ${express ? "pontiveRoutes, pontiveSession" : "handlePontive, pontive"} } = require("./pontive")`;

  return {
    packages: ["@pontive/server"],
    appType: "web",
    files: [{ path, contents: nodeModule(ts, esm) }],
    nextSteps: express
      ? [
          `In your server: ${importLine}; then app.use(pontiveRoutes) and app.use(pontiveSession) before your routes.`,
          "Sign in at /api/auth/login; req.pontiveSession is the signed-in session or null.",
        ]
      : [
          `In your server: ${importLine}; start each request with if (await handlePontive(req, res)) return;`,
          "Read the session with await pontive.getSession(req.headers.cookie). Sign in at /api/auth/login.",
        ],
  };
}

/**
 * Python and Go: the Pontive SDK for the language, which init leaves to pip or
 * Go to install, and no files. The instance is a confidential web app on the
 * server's loopback callback, as for Node; its variables go to .env.local,
 * which the app loads itself (neither SDK reads a file).
 */
function serverLanguage(project: Project, language: "python" | "go"): ScaffoldPlan {
  const sdk = language === "python" ? "pontive" : "github.com/pontivehq/pontive-go/serverauth";
  const [command, args] = installCommand(project.packageManager, [sdk]);

  return {
    packages: [],
    appType: "web",
    files: [],
    nextSteps:
      language === "python"
        ? [
            `Install the SDK: ${command} ${args.join(" ")}`,
            'Load .env.local before the SDK is configured, e.g. with python-dotenv: load_dotenv(".env.local").',
            "Sign-in, sessions and API protection: https://www.pontive.com/docs/python",
          ]
        : [
            `Add the SDK: ${command} ${args.join(" ")}`,
            "Load .env.local into the environment before the server starts, e.g. set -a; . ./.env.local; set +a.",
            "Sign-in, sessions and API protection: https://www.pontive.com/docs/go",
          ],
  };
}

export function scaffoldPlan(project: Project): ScaffoldPlan {
  switch (project.framework) {
    case "nextjs":
      return nextjs(project);
    case "vite-react":
      return viteReact(project);
    case "express":
      return node(project, true);
    case "node":
      return node(project, false);
    case "python":
    case "go":
      return serverLanguage(project, project.framework);
  }
}

export interface ScaffoldWrite {
  written: string[];
  skipped: { path: string; reason: string; manual?: string }[];
}

/** Creates the plan's files. Never overwrites: an existing file is skipped and reported. */
export function writeScaffold(cwd: string, files: ScaffoldFile[]): ScaffoldWrite {
  const result: ScaffoldWrite = { written: [], skipped: [] };

  for (const file of files) {
    const target = join(cwd, file.path);
    const blocker = [file.path, ...(file.unlessExists ?? [])].find((p) => existsSync(join(cwd, p)));
    if (blocker) {
      result.skipped.push({ path: file.path, reason: `${blocker} exists`, ...(file.manual ? { manual: file.manual } : {}) });
      continue;
    }

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.contents);
    result.written.push(file.path);
  }

  return result;
}
